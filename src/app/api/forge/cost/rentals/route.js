import { NextResponse } from "next/server";
import { priceRentalRecord, validateRentalInput } from "@/domains/cost-tracking/costDailyLogs";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";
import { enrichRental, loadRentals, resolveRateBasis } from "../dailyLogShared";

// Equipment rental records: estimate prices the PLANNED duration
// (cheapest tiers + minimums + delivery/pickup + unload/reload) from
// the pinned rate-table version effective on the on-rent date; the
// expected billed amount reprices the ACTUAL duration once the actual
// off-rent date lands. Same estimated -> billed -> reconciled flow as
// daily log lines.

export async function GET(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const url = new URL(request.url);
    const projectId = url.searchParams.get("projectId");
    const rentals = await loadRentals(authenticated, { projectId });
    if (rentals.missingTable) return notAppliedResponse();
    if (rentals.error) throw rentals.error;
    return NextResponse.json({ success: true, rentals: rentals.data.map(enrichRental) });
  } catch (error) {
    console.error("Cost rental list error", error);
    return NextResponse.json({ error: "Unable to load equipment rentals." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateRentalInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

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

    const priced = priceRentalRecord(value, basis.rates);
    if (!priced.ok) {
      return NextResponse.json(
        { error: `This rental cannot be priced yet: ${priced.errors.join(" ")}`, errors: priced.errors },
        { status: 400 },
      );
    }

    const now = new Date().toISOString();
    const row = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_equipment_rental_${crypto.randomUUID()}`,
      ...value,
      ...basis.basis,
      estimated_amount: priced.estimated_amount,
      estimate_source: priced.estimate_source,
      expected_billed_amount: priced.expected_billed_amount,
      estimate_breakdown: priced.breakdown,
      status: "estimated",
      billed_amount: null,
      billed_date: null,
      invoice_ref: null,
      reconciled_date: null,
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_equipment_rentals").insert(row);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project, cost code, work package, or rate table was not found." }, { status: 400 });
      }
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json({ error: "That rental does not add up. Check the dates and amounts and try again." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const tierNote = priced.breakdown.plannedTierLabel
      ? ` Planned ${priced.breakdown.plannedDays} day(s) bills as ${priced.breakdown.plannedTierLabel}${priced.breakdown.plannedMinimumApplied ? ` (minimum ${priced.breakdown.minRentalDays} days applied)` : ""}.`
      : "";
    const expectedNote = priced.expected_billed_amount !== null
      ? ` Actual ${priced.breakdown.actualDays} day(s) reprices to an expected billed ${money(priced.expected_billed_amount)}${priced.breakdown.tierBoundaryCrossed ? ` — tier changed from ${priced.breakdown.plannedTierLabel} to ${priced.breakdown.actualTierLabel}` : ""}.`
      : "";
    const warning = priced.warnings.length ? ` Heads up: ${priced.warnings.join(" ")}` : "";
    return NextResponse.json({
      success: true,
      rentalId: row.id,
      estimatedAmount: priced.estimated_amount,
      expectedBilledAmount: priced.expected_billed_amount,
      message: `Saved rental "${value.equipment_type}" (${value.operated ? "operated" : "bare"}) — estimated ${money(priced.estimated_amount)}${priced.estimate_source === "manual_override" ? " (manual)" : ""}.${tierNote}${expectedNote}${warning}`,
    });
  } catch (error) {
    console.error("Cost rental create error", error);
    return NextResponse.json({ error: "Unable to save this equipment rental." }, { status: 500 });
  }
}
