import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { fetchLinkOptions } from "../crmRouteShared";

// FORGE CRM slice 4 -- linkage picker options: Rental tenants/vendors/
// contractors in this workspace + Cost Tracking company names when that
// table exists. Missing tables degrade to empty lists, never a 503.

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const options = await fetchLinkOptions(
      authenticated.supabaseClient, authenticated.effectiveOwnerId);
    return NextResponse.json({ success: true, ...options });
  } catch (error) {
    console.error("CRM link options error", error);
    return NextResponse.json({ error: "Unable to load link options." }, { status: 500 });
  }
}
