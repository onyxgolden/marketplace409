import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  NOTIFICATION_CATEGORY_LABELS,
  NOTIFICATION_CHANNEL_LABELS,
  effectivePreferences,
  validatePreferenceInput,
} from "@/domains/notifications/notifications";
import {
  UNIQUE_VIOLATION,
  findSubscriber,
  isMissing,
  notAppliedResponse,
} from "../notificationsRouteShared";

// Per-subscriber channel preferences. Stored rows are overrides only:
// no row means enabled. GET returns the effective category x channel
// matrix (defaults + overrides) for one subscriber; PUT upserts one
// preference.

export async function GET(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const subscriberId = new URL(request.url).searchParams.get("subscriberId") || "";
    if (!subscriberId) {
      return NextResponse.json({ error: "Choose a subscriber first." }, { status: 400 });
    }
    const found = await findSubscriber(
      authenticated.supabaseClient,
      authenticated.effectiveOwnerId,
      subscriberId,
    );
    if (found.response) return found.response;
    if (!found.subscriber) {
      return NextResponse.json({ error: "Subscriber not found." }, { status: 404 });
    }
    const { data, error } = await authenticated.supabaseClient
      .from("notification_preferences")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("subscriber_id", subscriberId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      subscriberId,
      subscriberName: found.subscriber.display_name,
      preferences: effectivePreferences(data || []),
      overrides: data || [],
    });
  } catch (error) {
    console.error("Preference list error", error);
    return NextResponse.json({ error: "Unable to load preferences." }, { status: 500 });
  }
}

export async function PUT(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validatePreferenceInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const found = await findSubscriber(
      authenticated.supabaseClient,
      authenticated.effectiveOwnerId,
      value.subscriber_id,
    );
    if (found.response) return found.response;
    if (!found.subscriber) {
      return NextResponse.json({ error: "That subscriber was not found." }, { status: 400 });
    }

    const now = new Date().toISOString();
    const { data: existing, error: existingError } = await authenticated.supabaseClient
      .from("notification_preferences")
      .select("id")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("subscriber_id", value.subscriber_id)
      .eq("category", value.category)
      .eq("channel", value.channel)
      .maybeSingle();
    if (existingError) {
      if (isMissing(existingError)) return notAppliedResponse();
      throw existingError;
    }

    const updateExisting = async () => authenticated.supabaseClient
      .from("notification_preferences")
      .update({ enabled: value.enabled, updated_at: now })
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("subscriber_id", value.subscriber_id)
      .eq("category", value.category)
      .eq("channel", value.channel)
      .select("id")
      .maybeSingle();

    if (existing) {
      const { error } = await updateExisting();
      if (error) {
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
    } else {
      const { error } = await authenticated.supabaseClient
        .from("notification_preferences")
        .insert({
          owner_id: authenticated.effectiveOwnerId,
          id: `notification_preference_${crypto.randomUUID()}`,
          ...value,
          created_at: now,
          updated_at: now,
        });
      if (error) {
        if (isMissing(error)) return notAppliedResponse();
        if (error.code === UNIQUE_VIOLATION) {
          // Lost a race with a concurrent upsert; update the winner.
          const retry = await updateExisting();
          if (retry.error) throw retry.error;
        } else {
          throw error;
        }
      }
    }

    const channelLabel = NOTIFICATION_CHANNEL_LABELS[value.channel];
    const categoryLabel = NOTIFICATION_CATEGORY_LABELS[value.category];
    return NextResponse.json({
      success: true,
      message: `${channelLabel} for ${categoryLabel.toLowerCase()} is now ${value.enabled ? "on" : "off"} for ${found.subscriber.display_name}.`,
    });
  } catch (error) {
    console.error("Preference update error", error);
    return NextResponse.json({ error: "Unable to save this preference." }, { status: 500 });
  }
}
