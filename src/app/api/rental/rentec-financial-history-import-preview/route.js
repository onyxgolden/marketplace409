import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { createRentecApiClient } from "@/domains/rentec-rental-migration/rentec-api.client";
import { buildRentecFinancialHistoryImportPreview, parseCutoffDate, resolveImportCutoffDate } from "@/domains/rentec-financial-history-import/rentecFinancialHistoryImportPreview";
import { fetchAllRentecFinancialHistoryTransactions } from "@/domains/rentec-financial-history-import/fetchAllRentecFinancialHistoryTransactions";
import { buildRentecFinancialHistoryImportBatchPlan } from "@/domains/rentec-financial-history-import/rentecFinancialHistoryImportBatchPlan";
import { fetchAllOwnerFinancialEvents } from "@/domains/rentec-financial-history-import/fetchAllOwnerFinancialEvents";
import { parseJsonObjectBody } from "@/domains/rentec-financial-history-import/parseJsonObjectBody";

// Read-only, end to end — never writes anything, mirrors the "preview only" contract already used
// by rentec-payment-import-preview/route.js and reconciliation-preview/route.js. Unlike the payment
// reconciliation preview (scoped to one FORGE-linked property per call), this covers the whole
// account in one pass: the goal is to see every place Rentec's own financial history and FORGE's
// financial_events table have drifted apart, including properties that were never linked into
// rental_units at all (e.g. archived properties, or properties only ever touched by the historical
// CSV import). client.inventory() already fetches Rentec properties with archived:true, so nothing
// is silently excluded here.
//
// existingFinancialEvents is read via fetchAllOwnerFinancialEvents() (paginated), not a plain
// .select() — PostgREST silently caps an unbounded select at its default page size (1000 rows), and
// an owner with more history than that would get evidence-matching that only sees part of the
// legacy data, misclassifying already-represented rows as safeMissing.

export async function POST(request) {
  const authenticated = await createAuthenticatedForgeApplication();
  if (authenticated.response) return authenticated.response;
  try {
    const ownerId = authenticated.user.id;
    const database = authenticated.supabaseClient;

    // Optional delta-import cutoff (YYYY-MM-DD) in the request body. A malformed or
    // non-object body is refused 400 (never silently a default preview), and an invalid
    // explicit cutoff is refused 400 before Rentec is ever called. Blank/null rule (one
    // consistent rule everywhere): null/undefined means "omitted"; a present-but-blank
    // string is invalid input, not an omission.
    let body;
    try {
      body = await parseJsonObjectBody(request);
    } catch (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const requestedCutoff = body?.cutoffDate;
    if (requestedCutoff !== undefined && requestedCutoff !== null) {
      try { parseCutoffDate(requestedCutoff); } catch (error) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
    }

    // Stored history is resolved BEFORE any Rentec call: the suggested cutoff (and the
    // fail-closed no-history refusal) is decided from what FORGE already holds, so a
    // provider failure can never surface as the no-history case, and a no-history owner
    // is refused without a wasted external fetch.
    const existingFinancialEvents = await fetchAllOwnerFinancialEvents(database, ownerId);

    // Default cutoff: the newest Rentec event_date already stored for this owner. That date
    // is a SUGGESTED cutoff, not proof of coverage — a partial approval, a same-date partial,
    // or a failed batch can leave real transactions un-imported even after it advances (the
    // preview's notes say so, and an earlier explicit cutoff recovers them). Fail closed
    // when there is no prior Rentec history at all and no explicit cutoff: refusing is safer
    // than silently previewing a full-history import the caller never asked for.
    const cutoffDate = resolveImportCutoffDate({ cutoffDate: requestedCutoff, existingFinancialEvents });
    if (!cutoffDate) {
      return NextResponse.json({ error: "No prior Rentec import found for this owner — pass an explicit cutoffDate (YYYY-MM-DD) to preview a full-history import." }, { status: 400 });
    }

    const client = createRentecApiClient();
    const inventory = await client.inventory();
    const propertyLabelById = new Map(inventory.propertyReferences.map((property) => [property.id, property.label]));

    const { rentecTransactions, fetchSummary: bareFetchSummary } = await fetchAllRentecFinancialHistoryTransactions(client, inventory.propertyIds);
    const fetchSummary = bareFetchSummary.map((entry) => ({ ...entry, label: propertyLabelById.get(entry.rentecPropertyId) || null }));

    const preview = buildRentecFinancialHistoryImportPreview({
      rentecTransactions,
      existingFinancialEvents,
      propertyLabelById,
      cutoffDate,
    });

    // batchPlan is the shape the authenticated import-control UI actually drives off — one row per
    // year with counts/dollar totals and the sourceRecordIds needed to approve it, with every
    // "Commissions"-category row (real-estate-purchase collision risk — see
    // rentecFinancialHistoryImportBatchPlan.js) already held back out of every year's batch.
    const batchPlan = buildRentecFinancialHistoryImportBatchPlan(preview.items);

    return NextResponse.json({
      success: true, status: "preview_only",
      notice: "Preparatory preview only — no data was written. Approve the safe-missing rows separately to import them.",
      cutoffDate,
      propertiesScanned: inventory.propertyIds.length,
      fetchSummary,
      preview,
      batchPlan,
    });
  } catch (error) {
    console.error("Rentec financial history import preview error", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unable to preview the Rentec financial history import." }, { status: 500 });
  }
}
