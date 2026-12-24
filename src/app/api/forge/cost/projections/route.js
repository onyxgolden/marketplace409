import { NextResponse } from "next/server";
import { isValidDateText, selectRateTable } from "@/domains/cost-tracking/costRates";
import { computeProjection } from "@/domains/cost-tracking/costProjection";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";
import {
  loadProjections,
  loadRateTables,
  loadRatesForTable,
  loadRemainingLines,
  loadRemainingWork,
} from "../projectionShared";

// Pinned projections. POST { remainingWorkId, rateTableId?, asOfDate? }
// prices the remaining work and stores a snapshot: rate table id +
// copied company/name/effective date + full breakdown + rate snapshot.
// Later rate edits never reprice it. Table resolution order: explicit
// rateTableId, else the header's rate_table_id, else the company's
// latest version effective on/before the as-of date. A manual ETC
// override on the header wins and is labeled manual; it may stand
// alone with no rate table. Unpriced lines refuse the pin (400) unless
// a manual override carries the ETC.

export async function GET(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const url = new URL(request.url);
    const remainingWorkId = url.searchParams.get("remainingWorkId");
    const projections = await loadProjections(authenticated, remainingWorkId);
    if (projections.missingTable) return notAppliedResponse();
    if (projections.error) throw projections.error;
    return NextResponse.json({ success: true, projections: projections.data });
  } catch (error) {
    console.error("Cost projection list error", error);
    return NextResponse.json({ error: "Unable to load projections." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const remainingWorkId = typeof body.remainingWorkId === "string"
      ? body.remainingWorkId.trim()
      : (typeof body.remaining_work_id === "string" ? body.remaining_work_id.trim() : "");
    if (!remainingWorkId) {
      return NextResponse.json({ error: "Pick the remaining work to price." }, { status: 400 });
    }
    const asOfRaw = body.asOfDate ?? body.as_of_date ?? null;
    if (asOfRaw !== null && asOfRaw !== "" && !isValidDateText(String(asOfRaw).trim())) {
      return NextResponse.json({ error: "As-of date must be a real date (YYYY-MM-DD)." }, { status: 400 });
    }

    const header = await loadRemainingWork(authenticated, remainingWorkId);
    if (header.missingTable) return notAppliedResponse();
    if (header.error) throw header.error;
    if (!header.data) return NextResponse.json({ error: "Remaining work not found." }, { status: 404 });
    const remaining = header.data;
    const asOfDate = (asOfRaw && String(asOfRaw).trim())
      || remaining.as_of_date
      || new Date().toISOString().slice(0, 10);

    const lines = await loadRemainingLines(authenticated, remainingWorkId);
    if (lines.missingTable) return notAppliedResponse();
    if (lines.error) throw lines.error;

    const tables = await loadRateTables(authenticated);
    if (tables.missingTable) return notAppliedResponse();
    if (tables.error) throw tables.error;

    const explicitTableId = typeof body.rateTableId === "string" && body.rateTableId.trim()
      ? body.rateTableId.trim()
      : (typeof body.rate_table_id === "string" && body.rate_table_id.trim()
        ? body.rate_table_id.trim() : null);
    let rateTable = null;
    if (explicitTableId || remaining.rate_table_id) {
      rateTable = tables.data.find((table) => table.id === (explicitTableId || remaining.rate_table_id)) || null;
      if (!rateTable) {
        return NextResponse.json({ error: "That rate table was not found." }, { status: 400 });
      }
    } else if (remaining.company_name) {
      rateTable = selectRateTable(tables.data, remaining.company_name, asOfDate);
      if (!rateTable && (remaining.etc_override_amount === null || remaining.etc_override_amount === undefined)) {
        return NextResponse.json(
          { error: `No ${remaining.company_name} rate table is effective on or before ${asOfDate}. Add one, pick a table directly, or set a manual ETC override.` },
          { status: 400 },
        );
      }
    } else if (remaining.etc_override_amount === null || remaining.etc_override_amount === undefined) {
      return NextResponse.json(
        { error: "Pick a rate table (or name the company so the effective version can be picked), or set a manual ETC override on the remaining work." },
        { status: 400 },
      );
    }

    let rates = { manpower: [], equipment: [], material: [] };
    if (rateTable) {
      const loaded = await loadRatesForTable(authenticated, rateTable.id);
      if (loaded.missingTable) return notAppliedResponse();
      if (loaded.error) throw loaded.error;
      rates = loaded.data;
    }

    const result = computeProjection(remaining, lines.data, rates);
    if (!result.ok) {
      return NextResponse.json(
        { error: `This remaining work cannot be priced yet: ${result.errors.join(" ")}`, errors: result.errors },
        { status: 400 },
      );
    }

    const projection = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_projection_${crypto.randomUUID()}`,
      remaining_work_id: remainingWorkId,
      rate_table_id: rateTable ? rateTable.id : null,
      rate_table_company: rateTable ? rateTable.company_name : null,
      rate_table_name: rateTable ? rateTable.name : null,
      rate_table_effective_date: rateTable ? rateTable.effective_date : null,
      as_of_date: asOfDate,
      etc_amount: result.etc,
      etc_computed_amount: result.etcComputed,
      etc_source: result.etcSource,
      breakdown: result.breakdown,
      rate_snapshot: rateTable
        ? {
          rateTable: {
            id: rateTable.id,
            company_name: rateTable.company_name,
            name: rateTable.name,
            effective_date: rateTable.effective_date,
          },
          manpower: rates.manpower,
          equipment: rates.equipment,
          material: rates.material,
        }
        : {},
      created_by: authenticated.user.id,
      created_at: new Date().toISOString(),
    };
    const { error } = await authenticated.supabaseClient.from("cost_projections").insert(projection);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That remaining work or rate table was not found." }, { status: 400 });
      }
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json({ error: "That projection does not add up. Check the remaining work and rates and try again." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const basis = result.etcSource === "manual_override"
      ? `manual ETC override${result.etcComputed !== null ? ` (rates compute ${money(result.etcComputed)})` : ""}`
      : `priced from "${rateTable.name}" (${rateTable.company_name}, effective ${rateTable.effective_date})`;
    const warning = result.errors.length
      ? ` Heads up: ${result.errors.join(" ")}`
      : "";
    return NextResponse.json({
      success: true,
      projectionId: projection.id,
      etcAmount: result.etc,
      etcComputedAmount: result.etcComputed,
      etcSource: result.etcSource,
      breakdown: result.breakdown,
      message: `Pinned projection: ETC ${money(result.etc)} — ${basis}, as of ${asOfDate}. Later rate edits will not reprice it.${warning}`,
    });
  } catch (error) {
    console.error("Cost projection create error", error);
    return NextResponse.json({ error: "Unable to run this projection." }, { status: 500 });
  }
}
