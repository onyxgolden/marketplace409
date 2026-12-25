import { NextResponse } from "next/server";
import {
  authenticatedContext,
  isMissingTable,
  notAppliedResponse,
} from "../../costRouteShared";

// Delete an import-history audit row. The imported transactions stay
// (their batch link nulls out) and their duplicate fingerprints stay,
// so re-importing the same file still skips instead of double-posting.

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { batchId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_import_batches")
      .delete()
      .eq("id", batchId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, file_name, imported_count")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Import record not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted the import record for ${data.file_name}. Its ${data.imported_count} transactions stay put.`,
    });
  } catch (error) {
    console.error("Cost import batch delete error", error);
    return NextResponse.json({ error: "Unable to delete this import record." }, { status: 500 });
  }
}
