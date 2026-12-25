import { NextResponse } from "next/server";
import {
  RECONCILIATION_STATUS_LABELS,
  enrichReconcilable,
  priceRentalRecord,
  validateReconciliationPatch,
  validateRentalInput,
} from "@/domains/cost-tracking/costDailyLogs";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../../costRouteShared";
import {
  loadRental,
  resolveRateBasis,
  snapshotRates,
  todayText,
} from "../../dailyLogShared";

// PATCH one rental. Reconciliation fields move estimated -> billed ->
// reconciled (never mixed with pricing edits in one call, same rule as
// log lines). Pricing edits reprice from the pinned snapshot; changing
// company/rate table re-pins. Once billed, the ESTIMATE is frozen --
// only the actual off-rent date (and with it the expected billed
// amount) may still move, since that is the reconciliation evidence.
// DELETE removes the record.

const RECONCILIATION_FIELDS = [
  "status", "billedAmount", "billed_amount", "billedDate", "billed_date",
  "reconciledDate", "reconciled_date", "invoiceRef", "invoice_ref",
];
const ESTIMATE_FIELDS = [
  "equipment_type", "operated", "units", "on_rent_date",
  "planned_off_rent_date", "include_delivery_pickup",
  "include_unload_reload", "estimated_amount_override",
];

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { rentalId } = await params;
    const body = await request.json().catch(() => ({}));
    const hasReconciliation = RECONCILIATION_FIELDS.some((field) => field in body);
    const pricingBody = { ...body };
    for (const field of RECONCILIATION_FIELDS) delete pricingBody[field];
    const hasPricing = Object.keys(pricingBody).length > 0;
    if (hasReconciliation && hasPricing) {
      return NextResponse.json(
        { error: "Save the rental changes and the billing/reconciliation change separately, so the estimate being billed is the one on record." },
        { status: 400 },
      );
    }
    if (!hasReconciliation && !hasPricing) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const existing = await loadRental(authenticated, rentalId);
    if (existing.missingTable) return notAppliedResponse();
    if (existing.error) throw existing.error;
    if (!existing.data) return NextResponse.json({ error: "Equipment rental not found." }, { status: 404 });
    const rental = existing.data;
    const now = new Date().toISOString();
    let patch;
    let message;

    if (hasReconciliation) {
      const result = validateReconciliationPatch(rental, body, { today: todayText() });
      if (!result.ok) {
        return NextResponse.json({ error: Object.values(result.errors)[0], errors: result.errors }, { status: 400 });
      }
      patch = result.value;
      const enriched = enrichReconcilable({ ...rental, ...patch });
      const varianceNote = enriched.varianceAmount === null
        ? ""
        : ` Billed ${money(patch.billed_amount)} vs estimated ${money(rental.estimated_amount)} — variance ${money(enriched.varianceAmount)}${enriched.variancePct === null ? "" : ` (${enriched.variancePct}%)`}.`;
      const expectedNote = rental.expected_billed_amount !== null
        && rental.expected_billed_amount !== undefined && patch.billed_amount !== null
        ? ` Expected billed at the actual duration was ${money(rental.expected_billed_amount)}.`
        : "";
      message = `Saved rental "${rental.equipment_type}" as ${RECONCILIATION_STATUS_LABELS[patch.status]}.${varianceNote}${expectedNote}`;
    } else {
      const { ok, errors, value } = validateRentalInput({ ...rental, ...pricingBody });
      if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
      const reference = await checkReferences(authenticated, value);
      if (reference.missingTable) return notAppliedResponse();
      if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

      const estimateChanged = ESTIMATE_FIELDS.some(
        (field) => JSON.stringify(value[field] ?? null) !== JSON.stringify(rental[field] ?? null),
      );
      const basisChanged = ("rate_table_id" in pricingBody || "rateTableId" in pricingBody)
        && value.rate_table_id !== rental.rate_table_id;
      const companyChanged = value.company_name !== rental.company_name;
      if (rental.status !== "estimated" && (estimateChanged || basisChanged || companyChanged)) {
        return NextResponse.json(
          { error: `This rental is already ${RECONCILIATION_STATUS_LABELS[rental.status].toLowerCase()}, so its estimate is frozen for variance. Only the actual off-rent date can still move — move it back to estimated first if the estimate itself was wrong.` },
          { status: 400 },
        );
      }

      let rates = snapshotRates(rental);
      let basisPatch = {};
      if (basisChanged || companyChanged) {
        const manualOnly = value.estimated_amount_override !== null
          && value.estimated_amount_override !== undefined;
        const basis = await resolveRateBasis(authenticated, {
          rateTableId: value.rate_table_id,
          companyName: value.company_name,
          asOfDate: value.on_rent_date,
          manualOnly,
        });
        if (basis.missingTable) return notAppliedResponse();
        if (basis.error) throw basis.error;
        if (basis.refusal) return NextResponse.json({ error: basis.refusal }, { status: 400 });
        rates = basis.rates;
        basisPatch = basis.basis;
      }
      const priced = priceRentalRecord(value, rates);
      if (!priced.ok) {
        return NextResponse.json(
          { error: `This rental cannot be priced yet: ${priced.errors.join(" ")}`, errors: priced.errors },
          { status: 400 },
        );
      }
      patch = {
        ...value,
        ...basisPatch,
        // Frozen estimate once billed; expected always reprices.
        estimated_amount: rental.status === "estimated" ? priced.estimated_amount : rental.estimated_amount,
        estimate_source: rental.status === "estimated" ? priced.estimate_source : rental.estimate_source,
        expected_billed_amount: priced.expected_billed_amount,
        estimate_breakdown: priced.breakdown,
      };
      const expectedNote = priced.expected_billed_amount !== null
        ? ` Actual ${priced.breakdown.actualDays} day(s) reprices to an expected billed ${money(priced.expected_billed_amount)}${priced.breakdown.tierBoundaryCrossed ? ` — tier changed from ${priced.breakdown.plannedTierLabel} to ${priced.breakdown.actualTierLabel}` : ""}.`
        : "";
      message = `Saved rental "${value.equipment_type}" — estimated ${money(patch.estimated_amount)}.${expectedNote}`;
    }

    const { data, error } = await authenticated.supabaseClient
      .from("cost_equipment_rentals")
      .update({ ...patch, updated_by: authenticated.user.id, updated_at: now })
      .eq("id", rentalId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, equipment_type, status, estimated_amount, billed_amount")
      .maybeSingle();
    if (error) {
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json({ error: "That rental does not add up — check the dates, and that the status matches the billed amount and dates." }, { status: 400 });
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project, cost code, work package, or rate table was not found." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Equipment rental not found." }, { status: 404 });
    return NextResponse.json({ success: true, message });
  } catch (error) {
    console.error("Cost rental update error", error);
    return NextResponse.json({ error: "Unable to update this equipment rental." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { rentalId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_equipment_rentals")
      .delete()
      .eq("id", rentalId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, equipment_type, status, estimated_amount")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Equipment rental not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted rental "${data.equipment_type}" (${RECONCILIATION_STATUS_LABELS[data.status] || data.status}, estimated ${money(data.estimated_amount)}).`,
    });
  } catch (error) {
    console.error("Cost rental delete error", error);
    return NextResponse.json({ error: "Unable to delete this equipment rental." }, { status: 500 });
  }
}
