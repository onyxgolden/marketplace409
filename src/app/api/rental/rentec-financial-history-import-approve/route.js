import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { createRentecApiClient } from "@/domains/rentec-rental-migration/rentec-api.client";
import { buildRentecFinancialHistoryImportPreview, parseCalendarDate, parseCutoffDate } from "@/domains/rentec-financial-history-import/rentecFinancialHistoryImportPreview";
import { fetchAllRentecFinancialHistoryTransactions } from "@/domains/rentec-financial-history-import/fetchAllRentecFinancialHistoryTransactions";
import { isCommissionsCategory, isZeroOrNegativeAmount } from "@/domains/rentec-financial-history-import/rentecFinancialHistoryImportBatchPlan";
import { fetchAllOwnerFinancialEvents } from "@/domains/rentec-financial-history-import/fetchAllOwnerFinancialEvents";
import { parseJsonObjectBody } from "@/domains/rentec-financial-history-import/parseJsonObjectBody";

// The one route in this workflow that writes anything — deliberately separate from the preview
// route, same reasoning as rentec-payment-import-approve/route.js and rentec-commit/route.js. A
// caller's request only ever names WHICH sourceRecordId values it wants approved — the financial
// facts actually applied (property, date, amount, direction, category, provenance metadata) always
// come from a fresh Rentec re-fetch and a freshly recomputed classification here, exactly mirroring
// the preview, never from the request body. A caller cannot fabricate a financial_events row, or
// smuggle an ambiguous/conflict row through as if it were safe, by constructing a POST body:
// anything the fresh recomputation doesn't call safeMissing is rejected before the RPC is ever
// called. approve_rentec_financial_history_import() then independently revalidates every row's
// shape/semantics and is idempotent via financial_events' own unique index, so a retried or
// concurrently-resubmitted batch can never insert a duplicate.
//
// The approval is BOUND to the cutoff the caller previewed: cutoffDate is required in the body
// (the UI pins the exact validated cutoff from its preview and sends it unchanged with every
// approval/retry), and this route NEVER recomputes a default from stored history. Recomputing
// would let another import — or a partially committed earlier approval — silently move the
// cutoff after the preview the operator acted on, and a partial approval could then strand
// same-date rows forever. A retry therefore replays the ORIGINAL pinned cutoff, and a
// deliberate earlier cutoff (recovery) is honored as sent, with the existing evidence/ID
// protections still deciding each row.
//
// The fetch itself shares fetchAllRentecFinancialHistoryTransactions() with the preview route so the
// two paths can never apply a different (or missing) pagination safety cap — approval must never act
// on a source snapshot the preview never actually showed. Likewise shares
// fetchAllOwnerFinancialEvents() for the *existing* financial_events read — a plain unbounded
// .select() is silently capped by PostgREST's default page size (1000 rows), which for an owner
// with more history than that would make the classifier's evidence-matching miss legacy rows it
// should have matched against, misclassifying them as safeMissing here too.
const MAX_ROWS_PER_RPC_CALL = 1000;

export async function POST(request) {
  const authenticated = await createAuthenticatedForgeApplication();
  if (authenticated.response) return authenticated.response;
  try {
    // A malformed or non-object body is refused 400, never a 500 and never a silent default.
    let body;
    try {
      body = await parseJsonObjectBody(request);
    } catch (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const importBatchId = String(body?.importBatchId || "").trim() || `rentec_financial_history_batch_${crypto.randomUUID()}`;
    const requestedSourceRecordIds = Array.isArray(body?.sourceRecordIds)
      ? [...new Set(body.sourceRecordIds.filter((id) => typeof id === "string" && id.trim() !== ""))]
      : [];
    // The effective cutoff is REQUIRED and must be the one the caller previewed — this route
    // never recomputes a default from stored history (see the header comment). An invalid
    // explicit cutoff is refused 400 before anything else happens. Blank/null rule (one
    // consistent rule everywhere): null/undefined means "omitted" — and an omitted cutoff is
    // a refusal here, not a default; a present-but-blank string is invalid input.
    const requestedCutoff = body?.cutoffDate;
    if (requestedCutoff === undefined || requestedCutoff === null) {
      return NextResponse.json({ error: "cutoffDate is required: approve only against the cutoff shown in the preview (YYYY-MM-DD)." }, { status: 400 });
    }
    let cutoffDate;
    try {
      cutoffDate = parseCutoffDate(requestedCutoff);
    } catch (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (requestedSourceRecordIds.length === 0) {
      return NextResponse.json({ error: "At least one approved sourceRecordId is required." }, { status: 400 });
    }

    const ownerId = authenticated.user.id;
    const database = authenticated.supabaseClient;

    const client = createRentecApiClient();
    const inventory = await client.inventory();
    const propertyLabelById = new Map(inventory.propertyReferences.map((property) => [property.id, property.label]));

    const { rentecTransactions } = await fetchAllRentecFinancialHistoryTransactions(client, inventory.propertyIds);

    const existingFinancialEvents = await fetchAllOwnerFinancialEvents(database, ownerId);

    // The cutoff above is the pinned one from the caller's preview — never recomputed here.
    // (No no-history refusal is needed on this route: an explicit cutoff is required, so a
    // first-run approval carries one by construction.)
    const freshPreview = buildRentecFinancialHistoryImportPreview({
      rentecTransactions,
      existingFinancialEvents,
      propertyLabelById,
      cutoffDate,
    });
    const freshBySourceRecordId = new Map(freshPreview.items.map((item) => [item.sourceRecordId, item]));

    const rejected = [];
    const approvedRows = [];
    // Parallel to approvedRows: the sourceRecordId of each row sent to the RPC, in chunk
    // order. Needed so a partial RPC failure can name exactly which rows are still
    // unknown (the ones in chunks that never ran) instead of leaving the panel to guess.
    const approvedIds = [];
    for (const sourceRecordId of requestedSourceRecordIds) {
      const fresh = freshBySourceRecordId.get(sourceRecordId);
      if (!fresh) {
        rejected.push({
          sourceRecordId,
          outcome: "rejected",
          reason: "This row is no longer present in a fresh Rentec fetch. Re-preview before approving.",
        });
        continue;
      }
      // Defense in depth, enforced here and not just in the classifier: the classifier
      // already excludes pre-cutoff rows from safeMissing and quarantines invalid dates, so
      // these can only trigger on a hand-constructed or stale request — but a date cutoff
      // must never be bypassable by naming a row directly, and a row with no real calendar
      // date must never reach the RPC (which requires event_date). Both use the same
      // canonical calendar parser as the classifier, never a slice-and-compare.
      // A cutoff-excluded row carries the structured outcome "excludedByCutoff",
      // NOT "rejected": exclusion by the cutoff is a filter, not evidence the row
      // was never imported — a row left uncertain by an earlier partial failure
      // must stay uncertain, never be labelled "not imported" (fix round 5, P1).
      const rowDate = parseCalendarDate(fresh.transactionDate);
      if (!rowDate) {
        // Structured outcome "invalidDate", parallel to "excludedByCutoff": an
        // invalid date is a current-attempt refusal, not evidence the row was
        // never imported — a row already uncertain must keep its uncertainty
        // instead of clearing to "not imported" (fix round 6, nonblocking
        // parallel improvement). The panel must tell this apart from a
        // genuinely unsafe rejection without parsing the reason string.
        rejected.push({
          sourceRecordId,
          outcome: "invalidDate",
          reason: "This row has a missing or invalid transaction date and cannot be approved.",
        });
        continue;
      }
      if (rowDate <= cutoffDate) {
        rejected.push({
          sourceRecordId,
          outcome: "excludedByCutoff",
          reason: `This row is dated ${fresh.transactionDate}, on or before the selected import cutoff ${cutoffDate}; excluded by the selected cutoff.`,
        });
        continue;
      }
      if (fresh.classification !== "safeMissing") {
        // Structured outcome, from the classifier's enum — never a parse of the human
        // reason string. A caller (the UI) must be able to tell "already represented, no
        // write needed" apart from "genuinely unsafe" without substring matching, or a
        // multi-chunk retry misreports committed rows as not imported.
        rejected.push({
          sourceRecordId,
          outcome: fresh.classification === "alreadyRepresented" ? "alreadyRepresented" : "rejected",
          reason: `This row is now classified as "${fresh.classification}", not safe to import automatically. Re-preview before approving.`,
        });
        continue;
      }
      // Held back even though fresh classification says safeMissing — see
      // rentecFinancialHistoryImportBatchPlan.js: a "Commissions" row can collide with an existing
      // legacy asset_purchase row under a different transaction_kind, and approving it risks a
      // duplicate, miscategorized financial_events row. Enforced here (not just batchPlan/the UI) so
      // a request built by hand can never bypass the exclusion.
      if (isCommissionsCategory(fresh.categoryName)) {
        rejected.push({ sourceRecordId, outcome: "rejected", reason: "This row's category (\"Commissions\") is held back from automatic import — it may already be recorded as a real-estate purchase under a different category. Requires manual review." });
        continue;
      }
      // A $0 (or negative) row has no financial impact to record, and the approval RPC correctly
      // rejects any non-positive amount as structurally invalid — but it fails closed on the whole
      // batch if even one row is invalid, so a single $0 row would otherwise block every other row
      // requested alongside it. Filtered out here (not just batchPlan) so a request built by hand
      // can't reintroduce it and take down an entire batch.
      if (isZeroOrNegativeAmount(fresh.financialEventRow.amount)) {
        rejected.push({ sourceRecordId, outcome: "rejected", reason: "This row has no positive amount (a $0 or negative transaction) and carries no financial impact to record." });
        continue;
      }
      approvedRows.push(fresh.financialEventRow);
      approvedIds.push(sourceRecordId);
    }

    const requestedIncomeCents = approvedRows.filter((row) => row.transaction_kind === "income").reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
    const requestedExpenseCents = approvedRows.filter((row) => row.transaction_kind === "expense").reduce((sum, row) => sum + Math.round(row.amount * 100), 0);

    // Rows the fresh reclassification already covers: resolved with no write needed.
    // A separate count (and the per-entry structured outcome above) so a caller can
    // show them as "already represented" instead of lumping them with genuinely
    // unsafe rejections as "not imported".
    const alreadyRepresentedCount = rejected.filter((entry) => entry.outcome === "alreadyRepresented").length;

    if (approvedRows.length === 0) {
      return NextResponse.json({
        success: true, importBatchId, cutoffDate, requestedCount: requestedSourceRecordIds.length,
        insertedCount: 0, skippedCount: 0, alreadyRepresentedCount, rejected,
        // No rows were sent to the RPC — the completed set and the chunk
        // receipts are empty, so a caller can union them without special-casing
        // this early return (fix round 4, P1.1).
        completedSourceRecordIds: [], chunkReceipts: [],
        incomeCents: 0, expenseCents: 0,
      });
    }

    // Chunked RPC writes. A chunk that fails AFTER earlier chunks committed must not
    // come back as a bare 500 that loses the committed counts: the caller needs the
    // truthful partial outcome — what completed, what is still unknown — to report the
    // recovery path honestly and to retry the same batch without mislabeling the
    // completed rows as not imported. The failed chunk's own rows are unknown (the RPC
    // may have partially committed before failing), never assumed imported or missing.
    //
    // The RPC returns only aggregate counts (insertedCount / skippedCount) — it does
    // NOT return which row it inserted vs skipped, and no migration expands it. So
    // the route must NOT claim per-ID attribution it cannot back:
    // completedSourceRecordIds is the set of rows the completed chunks were asked to
    // write (inserted + skipped together), and the inserted/represented split is an
    // aggregate count, never a per-ID claim. A caller that treats every completed ID
    // as session-inserted would suppress the represented bucket for a concurrently
    // inserted row and double-count it (fix round 4, P1.1).
    let insertedCount = 0;
    let skippedCount = 0;
    let completedIncomeCents = 0;
    let completedExpenseCents = 0;
    const chunkReceipts = [];
    let completedRowCount = 0;
    let rpcError = null;
    for (let start = 0; start < approvedRows.length; start += MAX_ROWS_PER_RPC_CALL) {
      const chunk = approvedRows.slice(start, start + MAX_ROWS_PER_RPC_CALL);
      let result;
      try {
        // A transport failure (a rejected RPC promise) must not lose the receipts
        // of the chunks that already committed — catch it here, inside the chunk
        // loop, and report the truthful partial outcome below instead of a bare
        // 500 (fix round 4, P1.2e).
        result = await database.rpc("approve_rentec_financial_history_import", {
          p_owner_id: ownerId,
          p_import_batch_id: importBatchId,
          p_rows: chunk,
        });
      } catch (thrown) {
        rpcError = thrown instanceof Error ? thrown : new Error("The import RPC call failed.");
        break;
      }
      const { data, error } = result || {};
      if (error || !data) {
        // A null/empty RPC result is a failure of this chunk, not a success with
        // zero counts — treat it like an RPC error so the partial outcome is
        // reported truthfully instead of silently dropping the chunk
        // (fix round 4, P1.2e).
        rpcError = error || new Error("The import RPC returned no result.");
        break;
      }
      // Validate the receipt shape before claiming any row resolved: the RPC
      // returns integer counts that must sum to the chunk length (migration
      // 20260823000000: skipped = requested - inserted, both non-negative).
      // A malformed non-null result (strings, negatives, NaN, a wrong sum) is
      // a chunk failure, not a success — otherwise NaN or partial counts would
      // falsely claim rows resolved (fix round 5, P1).
      const receiptInserted = data.insertedCount;
      const receiptSkipped = data.skippedCount;
      if (!Number.isInteger(receiptInserted) || !Number.isInteger(receiptSkipped) || receiptInserted < 0 || receiptSkipped < 0 || receiptInserted + receiptSkipped !== chunk.length) {
        rpcError = new Error("The import RPC returned malformed counts for a completed chunk.");
        break;
      }
      insertedCount += data.insertedCount;
      skippedCount += data.skippedCount;
      completedRowCount += chunk.length;
      completedIncomeCents += chunk.filter((row) => row.transaction_kind === "income").reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
      completedExpenseCents += chunk.filter((row) => row.transaction_kind === "expense").reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
      chunkReceipts.push({ chunkIndex: chunkReceipts.length, rowCount: chunk.length, insertedCount: data.insertedCount, skippedCount: data.skippedCount });
    }
    if (rpcError) {
      return NextResponse.json({
        error: rpcError instanceof Error ? rpcError.message : "Unable to approve the Rentec financial history import.",
        // Truthful partial outcome, not a bare failure: the completed chunks ARE
        // committed (the RPC said so); the remaining rows' outcome is unknown.
        partialFailure: true,
        success: false, importBatchId, cutoffDate,
        requestedCount: requestedSourceRecordIds.length,
        insertedCount, skippedCount,
        // The pre-RPC classification outcomes are known even though the RPC
        // failed partway: rows already represented need no write, and rows
        // genuinely unsafe were never sent. A response covering only the
        // completed/unknown split would lose them, and a retry of only the
        // unknown rows could then show Done while a conflict row is never
        // resolved (fix round 4, P1.2a).
        rejected,
        alreadyRepresentedCount,
        unknownCount: approvedRows.length - completedRowCount,
        unknownSourceRecordIds: approvedIds.slice(completedRowCount),
        completedSourceRecordIds: approvedIds.slice(0, completedRowCount),
        chunkReceipts,
        // Dollar totals of the rows in the COMPLETED chunks only (amounts requested in
        // those chunks, not verified inserted amounts) — the failed/unknown rows'
        // dollars are not in here.
        incomeCents: completedIncomeCents, expenseCents: completedExpenseCents,
      }, { status: 500 });
    }

    return NextResponse.json({
      success: true, importBatchId, cutoffDate,
      requestedCount: requestedSourceRecordIds.length,
      insertedCount, skippedCount, alreadyRepresentedCount, rejected,
      // Every row this call sent to the RPC, in chunk order — a successful call
      // returns its completed set too, so the caller can keep the session's
      // resolved-ID set complete across attempts and a later retry that reports
      // these rows as alreadyRepresented cannot double-count them into the
      // represented bucket (fix round 4, P1.1).
      completedSourceRecordIds: approvedIds,
      chunkReceipts,
      // Dollar totals of the rows actually sent to the RPC (== actually inserted, in the normal
      // sequential-approval flow; a nonzero skippedCount means a small part of this reflects rows a
      // concurrent request already inserted, not this call).
      incomeCents: requestedIncomeCents, expenseCents: requestedExpenseCents,
    });
  } catch (error) {
    console.error("Rentec financial history import approval error", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unable to approve the Rentec financial history import." }, { status: 500 });
  }
}
