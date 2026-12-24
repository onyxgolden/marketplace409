import { NextResponse } from "next/server";
import {
  RATE_KINDS,
  RATE_KIND_LABELS,
  RATE_KIND_TABLES,
  RATE_VALIDATORS,
  rateIdentity,
  rateLabel,
} from "@/domains/cost-tracking/costRates";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  UNIQUE_VIOLATION,
  authenticatedContext,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../../../costRouteShared";

// Rates inside one rate-table version. GET returns all three kinds.
// POST { kind: manpower|equipment|material, ...fields } adds one rate;
// a duplicate craft / equipment type+operated / material in the same
// version (including case-only duplicates) is refused in plain words.

export async function loadRateTable(authenticated, rateTableId) {
  const { data, error } = await authenticated.supabaseClient
    .from("cost_rate_tables")
    .select("*")
    .eq("id", rateTableId)
    .eq("owner_id", authenticated.effectiveOwnerId)
    .maybeSingle();
  if (error) return { error };
  return { data };
}

export async function GET(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { rateTableId } = await params;
    const table = await loadRateTable(authenticated, rateTableId);
    if (table.error) {
      if (isMissingTable(table.error)) return notAppliedResponse();
      throw table.error;
    }
    if (!table.data) return NextResponse.json({ error: "Rate table not found." }, { status: 404 });
    const rates = {};
    for (const kind of RATE_KINDS) {
      const { data, error } = await authenticated.supabaseClient
        .from(RATE_KIND_TABLES[kind])
        .select("*")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("rate_table_id", rateTableId)
        .order("created_at");
      if (error) {
        if (isMissingTable(error)) return notAppliedResponse();
        throw error;
      }
      rates[kind] = data || [];
    }
    return NextResponse.json({ success: true, rateTable: table.data, rates });
  } catch (error) {
    console.error("Cost rate list error", error);
    return NextResponse.json({ error: "Unable to load rates." }, { status: 500 });
  }
}

export async function POST(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { rateTableId } = await params;
    const body = await request.json().catch(() => ({}));
    const kind = body.kind;
    if (!RATE_KINDS.includes(kind)) {
      return NextResponse.json(
        { error: "Rate kind must be manpower, equipment, or material." },
        { status: 400 },
      );
    }
    const { ok, errors, value } = RATE_VALIDATORS[kind](body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const table = await loadRateTable(authenticated, rateTableId);
    if (table.error) {
      if (isMissingTable(table.error)) return notAppliedResponse();
      throw table.error;
    }
    if (!table.data) return NextResponse.json({ error: "Rate table not found." }, { status: 404 });

    const { data: existing, error: existingError } = await authenticated.supabaseClient
      .from(RATE_KIND_TABLES[kind])
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("rate_table_id", rateTableId);
    if (existingError) {
      if (isMissingTable(existingError)) return notAppliedResponse();
      throw existingError;
    }
    if ((existing || []).some((row) => rateIdentity(kind, row) === rateIdentity(kind, value))) {
      return NextResponse.json(
        { error: `"${rateLabel(kind, value)}" already has a ${RATE_KIND_LABELS[kind].toLowerCase()} rate in this table. Edit that one instead.` },
        { status: 409 },
      );
    }

    const now = new Date().toISOString();
    const rate = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_${kind}_rate_${crypto.randomUUID()}`,
      rate_table_id: rateTableId,
      ...value,
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from(RATE_KIND_TABLES[kind]).insert(rate);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `"${rateLabel(kind, value)}" already has a rate in this table. Edit that one instead.` },
          { status: 409 },
        );
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That rate table was not found." }, { status: 400 });
      }
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json(
          { error: "That rate does not add up — rates and percents must be zero or more, and equipment needs at least one priced tier." },
          { status: 400 },
        );
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const detail = kind === "manpower"
      ? ` at ${money(value.st_rate)}/hr straight time`
      : kind === "material"
        ? ` at ${money(value.unit_price)} per unit`
        : "";
    return NextResponse.json({
      success: true,
      rateId: rate.id,
      message: `Saved ${RATE_KIND_LABELS[kind].toLowerCase()} rate for ${rateLabel(kind, value)}${detail} in "${table.data.name}".`,
    });
  } catch (error) {
    console.error("Cost rate create error", error);
    return NextResponse.json({ error: "Unable to save this rate." }, { status: 500 });
  }
}
