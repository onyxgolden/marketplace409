import { NextResponse } from "next/server";
import {
  authenticatedContext,
  isMissingTable,
  notAppliedResponse,
} from "../costRouteShared";

// FORGE Cost Tracking -- import history (route /forge/cost).
// GET lists confirmed import batches, newest first: file, mapping,
// counts, total. Delete lives in [batchId]/route.js and only removes
// the audit row -- transactions and duplicate fingerprints stay.

export async function GET() {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_import_batches")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .order("created_at", { ascending: false });
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({ success: true, batches: data || [] });
  } catch (error) {
    console.error("Cost import batch list error", error);
    return NextResponse.json({ error: "Unable to load import history." }, { status: 500 });
  }
}
