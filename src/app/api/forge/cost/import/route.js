import { NextResponse } from "next/server";
import {
  FK_VIOLATION,
  UNIQUE_VIOLATION,
  authenticatedContext,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";
import {
  buildPreviewFor,
  readImportRequest,
  resolveImportMapping,
} from "../importShared";

// FORGE Cost Tracking -- import confirm (route /forge/cost).
// POST multipart file + mappingId or columnMap (+ projectId,
// allOrNothing). The file is re-parsed and re-validated here; the
// preview the user saw is never trusted. Default partial rule: good
// rows import, error/duplicate rows skip and are counted in the
// message and the batch record. allOrNothing=true refuses the whole
// file when any row has an error (duplicates still skip). Writes one
// cost_import_batches audit row + the transactions in one array
// insert; the fingerprint unique index is the duplicate guarantee.

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const input = await readImportRequest(request);
    if (input.error) return NextResponse.json({ error: input.error }, { status: input.status });

    const resolved = await resolveImportMapping(authenticated, input);
    if (resolved.missingTable) return notAppliedResponse();
    if (resolved.error) return NextResponse.json({ error: resolved.error }, { status: resolved.status });
    if (resolved.inspect) {
      return NextResponse.json(
        { error: "Match the file columns to cost fields first, then preview before importing." },
        { status: 400 },
      );
    }

    const preview = await buildPreviewFor(authenticated, input, resolved);
    if (preview.missingTable) return notAppliedResponse();
    if (!preview.ok) {
      return NextResponse.json(
        { error: Object.values(preview.errors)[0], errors: preview.errors },
        { status: 400 },
      );
    }
    const { summary } = preview;
    if (input.allOrNothing && summary.errorCount > 0) {
      return NextResponse.json({
        error: `Nothing imported — ${summary.errorCount} of ${summary.rowCount} rows have errors and all-or-nothing is on. Fix the file or turn it off to import the good rows.`,
        summary,
      }, { status: 400 });
    }
    if (!summary.importableCount) {
      return NextResponse.json({
        error: summary.duplicateCount && !summary.errorCount
          ? "Nothing imported — every row in this file was already imported."
          : "Nothing imported — no row in this file passed validation.",
        summary,
      }, { status: 400 });
    }

    const now = new Date().toISOString();
    const batch = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_import_batch_${crypto.randomUUID()}`,
      mapping_id: resolved.mapping?.id || null,
      mapping_name: resolved.mapping?.name || null,
      project_id: resolved.defaults.projectId || null,
      file_name: input.fileName,
      file_fingerprint: input.fileFingerprint,
      target: "transactions",
      row_count: summary.rowCount,
      imported_count: summary.importableCount,
      error_count: summary.errorCount,
      duplicate_count: summary.duplicateCount,
      imported_total: summary.importableTotal,
      created_by: authenticated.user.id,
      created_at: now,
    };
    const client = authenticated.supabaseClient;
    const { error: batchError } = await client.from("cost_import_batches").insert(batch);
    if (batchError) {
      if (isMissingTable(batchError)) return notAppliedResponse();
      if (batchError.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project or saved mapping was not found." }, { status: 400 });
      }
      throw batchError;
    }

    const transactions = preview.rows
      .filter((row) => !row.errors.length && !row.duplicate)
      .map((row) => {
        const { costCodeLabel, ...value } = row.value;
        return {
          owner_id: authenticated.effectiveOwnerId,
          id: `cost_transaction_${crypto.randomUUID()}`,
          ...value,
          import_batch_id: batch.id,
          import_row_fingerprint: row.fingerprint,
          created_by: authenticated.user.id,
          updated_by: authenticated.user.id,
          created_at: now,
          updated_at: now,
        };
      });
    const { error: insertError } = await client.from("cost_transactions").insert(transactions);
    if (insertError) {
      // Best-effort cleanup so a failed confirm leaves no audit row
      // claiming rows that never posted. If cleanup itself fails the
      // batch stays as evidence; counts say what was attempted.
      await client.from("cost_import_batches")
        .delete()
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("id", batch.id);
      if (insertError.code === UNIQUE_VIOLATION) {
        return NextResponse.json({
          error: "Nothing imported — some rows were imported at the same time by someone else. Preview again to see what is left.",
          summary,
        }, { status: 409 });
      }
      if (insertError.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "Nothing imported — a project, cost code, or work package in this file was not found." },
          { status: 400 },
        );
      }
      if (isMissingTable(insertError)) return notAppliedResponse();
      throw insertError;
    }

    return NextResponse.json({
      success: true,
      batchId: batch.id,
      summary,
      message: `Imported ${summary.importableCount} cost transactions totaling ${money(summary.importableTotal)} from ${input.fileName}`
        + (summary.errorCount ? `; skipped ${summary.errorCount} rows with errors` : "")
        + (summary.duplicateCount ? `; skipped ${summary.duplicateCount} already-imported rows` : "")
        + ".",
    });
  } catch (error) {
    console.error("Cost import error", error);
    return NextResponse.json({ error: "Unable to import this file." }, { status: 500 });
  }
}
