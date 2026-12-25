import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { isMissing, notAppliedResponse } from "../../crmRouteShared";

// Delete one import-history record. Imported contacts/companies and
// their duplicate fingerprints survive (import_batch_id SET NULL), so
// re-importing the same file still skips instead of duplicating.

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { batchId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("crm_import_batches")
      .delete()
      .eq("id", batchId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, file_name, target, imported_count")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Import record not found." }, { status: 404 });
    const noun = data.target === "contacts" ? "contacts" : "companies";
    return NextResponse.json({
      success: true,
      message: `Deleted the import record for ${data.file_name || "that file"}. Its ${data.imported_count} imported ${noun} were kept.`,
    });
  } catch (error) {
    console.error("CRM import record delete error", error);
    return NextResponse.json({ error: "Unable to delete this import record." }, { status: 500 });
  }
}
