import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
  isSignupGateEnabled, validateSignupInput,
} from "@/domains/publishing/members";

// FORGE Publishing slice 3 -- public signup/join. OFF by default:
// unless FORGE_PUBLISHING_SIGNUP_ENABLED is exactly "true" AND the
// publication owner is pinned (FORGE_PUBLISHING_OWNER_ID) AND the
// service key is present, every call 404s in plain words and nothing
// is written. The write goes through the service-role-only
// publishing_member_signup RPC, so the gate cannot be bypassed by
// calling PostgREST directly. Honeypot filled = pretend success,
// write nothing. Already-member / unsubscribed / suppressed answer
// identically to a fresh signup (no email-existence oracle, no
// reactivation). No email is sent (slice 4).

const THANKS = "Thanks — you're on the list.";
const NOT_OPEN = "Signups are not open.";

export function signupConfig(env = process.env) {
  if (!isSignupGateEnabled(env)) return null;
  const ownerId = typeof env.FORGE_PUBLISHING_OWNER_ID === "string"
    ? env.FORGE_PUBLISHING_OWNER_ID.trim() : "";
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!ownerId || !url || !serviceKey) return null;
  return { ownerId, url, serviceKey };
}

function isMissingRpc(error) {
  const text = `${error?.code || ""} ${error?.message || ""}`;
  return /42P01|42703|PGRST202|PGRST204|PGRST205|42883|does not exist|Could not find/i.test(text);
}

export async function POST(request) {
  const config = signupConfig();
  if (!config) {
    return NextResponse.json({ error: NOT_OPEN }, { status: 404 });
  }
  try {
    const body = await request.json().catch(() => ({}));
    const checked = validateSignupInput(body);
    if (checked.honeypot) {
      return NextResponse.json({ success: true, message: THANKS });
    }
    if (!checked.ok) {
      return NextResponse.json(
        { error: Object.values(checked.errors)[0], errors: checked.errors },
        { status: 400 });
    }
    const supabase = createClient(config.url, config.serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { error } = await supabase.rpc("publishing_member_signup", {
      p_owner_id: config.ownerId,
      p_email: checked.value.email,
      p_name: checked.value.name,
    });
    if (error) {
      if (isMissingRpc(error)) {
        return NextResponse.json(
          { error: "Signups are not available yet — please try again later." },
          { status: 503 });
      }
      throw error;
    }
    return NextResponse.json({ success: true, message: THANKS });
  } catch (error) {
    console.error("Publishing signup error", error);
    return NextResponse.json(
      { error: "Unable to sign you up. Try again." }, { status: 500 });
  }
}
