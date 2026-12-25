import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { isMissing, notAppliedResponse } from "../crmRouteShared";

// FORGE CRM slice 4 -- import history (audit batches, newest first).

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { data, error } = await authenticated.supabaseClient
      .from("crm_import_batches")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    const batches = [...(data || [])].sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || "")));
    return NextResponse.json({ success: true, batches });
  } catch (error) {
    console.error("CRM import history error", error);
    return NextResponse.json({ error: "Unable to load import history." }, { status: 500 });
  }
}
