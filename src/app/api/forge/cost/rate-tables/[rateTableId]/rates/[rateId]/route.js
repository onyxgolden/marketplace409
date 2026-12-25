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
  UNIQUE_VIOLATION,
  authenticatedContext,
  isMissingTable,
  notAppliedResponse,
} from "../../../../costRouteShared";

// PATCH/DELETE one rate inside a version. Kind comes from ?kind= or the
// PATCH body. Editing a rate never reprices a pinned projection (the
// projection carries its snapshot); it prices the next projection run.

function kindOf(request, body) {
  const url = new URL(request.url);
  return url.searchParams.get("kind") || body?.kind;
}

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { rateTableId, rateId } = await params;
    const body = await request.json().catch(() => ({}));
    const kind = kindOf(request, body);
    if (!RATE_KINDS.includes(kind)) {
      return NextResponse.json({ error: "Rate kind must be manpower, equipment, or material." }, { status: 400 });
    }
    const tableName = RATE_KIND_TABLES[kind];
    const { data: existing, error: existingError } = await authenticated.supabaseClient
      .from(tableName)
      .select("*")
      .eq("id", rateId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("rate_table_id", rateTableId)
      .maybeSingle();
    if (existingError) {
      if (isMissingTable(existingError)) return notAppliedResponse();
      throw existingError;
    }
    if (!existing) return NextResponse.json({ error: "Rate not found." }, { status: 404 });

    const { ok, errors, value } = RATE_VALIDATORS[kind](body, { partial: true, existing });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const merged = { ...existing, ...value };
    const { data: siblings, error: siblingError } = await authenticated.supabaseClient
      .from(tableName)
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("rate_table_id", rateTableId);
    if (siblingError) {
      if (isMissingTable(siblingError)) return notAppliedResponse();
      throw siblingError;
    }
    if ((siblings || []).some((row) => row.id !== rateId
      && rateIdentity(kind, row) === rateIdentity(kind, merged))) {
      return NextResponse.json(
        { error: `"${rateLabel(kind, merged)}" already has a ${RATE_KIND_LABELS[kind].toLowerCase()} rate in this table. Edit that one instead.` },
        { status: 409 },
      );
    }

    const patch = { ...value, updated_by: authenticated.user.id, updated_at: new Date().toISOString() };
    const { data, error } = await authenticated.supabaseClient
      .from(tableName)
      .update(patch)
      .eq("id", rateId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("rate_table_id", rateTableId)
      .select("*")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json({ error: "That rate already exists in this table. Edit that one instead." }, { status: 409 });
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
    if (!data) return NextResponse.json({ error: "Rate not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Saved ${RATE_KIND_LABELS[kind].toLowerCase()} rate for ${rateLabel(kind, data)}. Pinned projections keep their snapshot rates.`,
    });
  } catch (error) {
    console.error("Cost rate update error", error);
    return NextResponse.json({ error: "Unable to update this rate." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { rateTableId, rateId } = await params;
    const kind = kindOf(request, null);
    if (!RATE_KINDS.includes(kind)) {
      return NextResponse.json({ error: "Rate kind must be manpower, equipment, or material." }, { status: 400 });
    }
    const { data, error } = await authenticated.supabaseClient
      .from(RATE_KIND_TABLES[kind])
      .delete()
      .eq("id", rateId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("rate_table_id", rateTableId)
      .select("*")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Rate not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted the ${RATE_KIND_LABELS[kind].toLowerCase()} rate for ${rateLabel(kind, data)}.`,
    });
  } catch (error) {
    console.error("Cost rate delete error", error);
    return NextResponse.json({ error: "Unable to delete this rate." }, { status: 500 });
  }
}
