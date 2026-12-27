import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  buildMemberImportPreview, loadMemberImportContext,
  readMemberImportRequest,
} from "../../membersImportShared";
import {
  UNIQUE_VIOLATION, isMissing, notAppliedResponse,
} from "../../publishingRouteShared";

// FORGE Publishing slice 3 -- CSV member import confirm. Re-parses and
// re-validates server-side; client rows are never trusted. Partial by
// default: good rows import, error/duplicate rows skip and are counted
// in the confirmation + batch audit record. allOrNothing refuses the
// whole file on any row error (duplicates still skip). Batch row first
// (FK), then one array insert (atomic statement; the partial unique
// fingerprint + email indexes are the duplicate guarantee -- a race
// surfaces as a plain-words 409 and the batch audit row is cleaned up
// best-effort, CRM pattern).

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const client = authenticated.supabaseClient;
    const parsed = await readMemberImportRequest(request);
    if (parsed.error) {
      return NextResponse.json({ error: parsed.error }, { status: parsed.status });
    }
    if (!parsed.columnMap) {
      return NextResponse.json(
        { error: "Map the file columns before importing." }, { status: 400 });
    }
    const context = await loadMemberImportContext(client, ownerId);
    if (context.response) return context.response;
    const built = buildMemberImportPreview(parsed, context);
    if (built.response) return built.response;
    const { preview } = built;
    const { counts } = preview;

    if (parsed.allOrNothing && counts.errors > 0) {
      return NextResponse.json(
        {
          error: `Nothing was imported: ${counts.errors} row${counts.errors === 1 ? "" : "s"} ha${counts.errors === 1 ? "s" : "ve"} errors and all-or-nothing is on. Fix the file or turn it off.`,
          counts,
        },
        { status: 400 },
      );
    }
    const posting = preview.rows.filter((row) => row.value && !row.duplicate);
    if (!posting.length) {
      return NextResponse.json(
        {
          error: counts.duplicates && !counts.errors
            ? "Nothing was imported: every row was already a member or already imported."
            : "Nothing was imported: no row in this file can be imported.",
          counts,
        },
        { status: 400 },
      );
    }

    const now = new Date().toISOString();
    const batch = {
      owner_id: ownerId,
      id: `publishing_member_import_batch_${crypto.randomUUID()}`,
      file_name: parsed.fileName,
      file_fingerprint: parsed.fileFingerprint,
      row_count: counts.rowCount,
      imported_count: posting.length,
      error_count: counts.errors,
      duplicate_count: counts.duplicates,
      created_at: now,
    };
    const { error: batchError } = await client
      .from("publishing_member_import_batches").insert(batch);
    if (batchError) {
      if (isMissing(batchError)) return notAppliedResponse();
      throw batchError;
    }
    const cleanupBatch = async () => {
      await client.from("publishing_member_import_batches")
        .delete().eq("owner_id", ownerId).eq("id", batch.id);
    };

    const records = posting.map((row) => ({
      owner_id: ownerId,
      id: `publishing_member_${crypto.randomUUID()}`,
      ...row.value,
      auth_user_id: null,
      crm_contact_id: null,
      subscribed_at: now,
      unsubscribed_at: null,
      suppressed_at: null,
      suppression_reason: null,
      import_batch_id: batch.id,
      import_row_fingerprint: row.fingerprint,
      created_at: now,
      updated_at: now,
    }));
    const { error: insertError } = await client
      .from("publishing_members").insert(records);
    if (insertError) {
      await cleanupBatch();
      if (insertError.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: "Some rows were just imported elsewhere. Preview again — already-imported rows will skip." },
          { status: 409 },
        );
      }
      if (isMissing(insertError)) return notAppliedResponse();
      throw insertError;
    }

    const parts = [`Imported ${posting.length} member${posting.length === 1 ? "" : "s"}`];
    if (counts.duplicates) {
      parts.push(`skipped ${counts.duplicates} duplicate row${counts.duplicates === 1 ? "" : "s"}`);
    }
    if (counts.errors) {
      parts.push(`skipped ${counts.errors} row${counts.errors === 1 ? "" : "s"} with errors`);
    }
    return NextResponse.json({
      success: true,
      batchId: batch.id,
      counts,
      message: `${parts.join("; ")}.`,
    });
  } catch (error) {
    console.error("Publishing member import error", error);
    return NextResponse.json({ error: "Unable to import this file." }, { status: 500 });
  }
}
