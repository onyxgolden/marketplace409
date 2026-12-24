import { NextResponse } from "next/server";
import { validateRateTableInput } from "@/domains/cost-tracking/costRates";
import {
  UNIQUE_VIOLATION,
  authenticatedContext,
  isMissingTable,
  notAppliedResponse,
} from "../costRouteShared";

// FORGE Cost Tracking -- per-company rate tables (effective-dated
// versions). GET lists versions newest-effective first per company with
// rate counts; POST creates a version. One version per company +
// effective date (409 in plain words).

export async function GET(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const url = new URL(request.url);
    const companyName = url.searchParams.get("companyName");

    let query = authenticated.supabaseClient
      .from("cost_rate_tables")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (companyName) query = query.eq("company_name", companyName);
    const { data, error } = await query.order("effective_date", { ascending: false });
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const rateTables = data || [];
    const counts = {};
    for (const [kind, table] of [
      ["manpower", "cost_manpower_rates"],
      ["equipment", "cost_equipment_rates"],
      ["material", "cost_material_rates"],
    ]) {
      const { data: rows, error: countError } = await authenticated.supabaseClient
        .from(table)
        .select("rate_table_id")
        .eq("owner_id", authenticated.effectiveOwnerId);
      if (countError) {
        if (isMissingTable(countError)) return notAppliedResponse();
        throw countError;
      }
      for (const row of rows || []) {
        counts[row.rate_table_id] = counts[row.rate_table_id] || {};
        counts[row.rate_table_id][kind] = (counts[row.rate_table_id][kind] || 0) + 1;
      }
    }
    return NextResponse.json({
      success: true,
      rateTables: rateTables.map((table) => ({
        ...table,
        rateCounts: {
          manpower: counts[table.id]?.manpower || 0,
          equipment: counts[table.id]?.equipment || 0,
          material: counts[table.id]?.material || 0,
        },
      })),
    });
  } catch (error) {
    console.error("Cost rate table list error", error);
    return NextResponse.json({ error: "Unable to load rate tables." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateRateTableInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const now = new Date().toISOString();
    const rateTable = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_rate_table_${crypto.randomUUID()}`,
      ...value,
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_rate_tables").insert(rateTable);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `${value.company_name} already has a rate table effective ${value.effective_date}. Edit that one, or pick a different effective date.` },
          { status: 409 },
        );
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      rateTableId: rateTable.id,
      message: `Saved rate table "${value.name}" for ${value.company_name}, effective ${value.effective_date}. Add its manpower, equipment, and material rates next.`,
    });
  } catch (error) {
    console.error("Cost rate table create error", error);
    return NextResponse.json({ error: "Unable to save this rate table." }, { status: 500 });
  }
}
