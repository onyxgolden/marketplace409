import { NextResponse } from "next/server";
import { LINE_TABLES, validateRemainingWorkInput } from "@/domains/cost-tracking/costProjection";
import { latestProjectionsByRemaining } from "@/domains/cost-tracking/costProjection";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";
import { loadProjections } from "../projectionShared";

// Remaining-work inputs per project + cost code (+ optional work package):
// header (rate table / company / as-of / manual ETC override) plus
// manpower / equipment / material lines. GET returns headers with lines
// and the latest pinned projection each. POST creates header + lines;
// a line failure rolls the header back (best effort) so no half record
// is left behind.

export async function GET(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const url = new URL(request.url);
    const projectId = url.searchParams.get("projectId");

    let query = authenticated.supabaseClient
      .from("cost_remaining_work")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (projectId) query = query.eq("project_id", projectId);
    const { data, error } = await query.order("created_at");
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const headers = data || [];
    const linesByHeader = new Map(headers.map((header) => [header.id, { manpower: [], equipment: [], material: [] }]));
    for (const kind of ["manpower", "equipment", "material"]) {
      const { data: rows, error: lineError } = await authenticated.supabaseClient
        .from(LINE_TABLES[kind])
        .select("*")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .order("created_at");
      if (lineError) {
        if (isMissingTable(lineError)) return notAppliedResponse();
        throw lineError;
      }
      for (const row of rows || []) {
        if (linesByHeader.has(row.remaining_work_id)) linesByHeader.get(row.remaining_work_id)[kind].push(row);
      }
    }
    const projections = await loadProjections(authenticated);
    if (projections.missingTable) return notAppliedResponse();
    if (projections.error) throw projections.error;
    const latest = new Map(
      latestProjectionsByRemaining(projections.data).map((p) => [p.remaining_work_id, p]),
    );
    return NextResponse.json({
      success: true,
      remainingWork: headers.map((header) => ({
        ...header,
        lines: linesByHeader.get(header.id),
        latestProjection: latest.get(header.id) || null,
      })),
    });
  } catch (error) {
    console.error("Cost remaining-work list error", error);
    return NextResponse.json({ error: "Unable to load remaining work." }, { status: 500 });
  }
}

export async function insertLines(authenticated, remainingWorkId, lines) {
  const now = new Date().toISOString();
  for (const kind of ["manpower", "equipment", "material"]) {
    for (const line of lines?.[kind] || []) {
      const row = {
        owner_id: authenticated.effectiveOwnerId,
        id: `cost_remaining_${kind}_${crypto.randomUUID()}`,
        remaining_work_id: remainingWorkId,
        ...line,
        created_at: now,
        updated_at: now,
      };
      const { error } = await authenticated.supabaseClient.from(LINE_TABLES[kind]).insert(row);
      if (error) return { error };
    }
  }
  return {};
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value, lines } = validateRemainingWorkInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const now = new Date().toISOString();
    const header = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_remaining_work_${crypto.randomUUID()}`,
      ...value,
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_remaining_work").insert(header);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project, cost code, work package, or rate table was not found." }, { status: 400 });
      }
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json({ error: "Those remaining-work figures must be zero or more." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const lineResult = await insertLines(authenticated, header.id, lines);
    if (lineResult.error) {
      // Roll the header back so a failed line never leaves a half record.
      await authenticated.supabaseClient
        .from("cost_remaining_work")
        .delete()
        .eq("id", header.id)
        .eq("owner_id", authenticated.effectiveOwnerId);
      if (isMissingTable(lineResult.error)) return notAppliedResponse();
      if (lineResult.error.code === CHECK_VIOLATION || lineResult.error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "One of those remaining-work lines does not add up. Check the hours, days, and quantities and try again." }, { status: 400 });
      }
      throw lineResult.error;
    }
    const lineCount = ["manpower", "equipment", "material"]
      .reduce((sum, kind) => sum + (lines?.[kind]?.length || 0), 0);
    const overrideNote = value.etc_override_amount !== null && value.etc_override_amount !== undefined
      ? ` Manual ETC override ${money(value.etc_override_amount)} (labeled manual).`
      : "";
    return NextResponse.json({
      success: true,
      remainingWorkId: header.id,
      message: `Saved remaining work with ${lineCount} line${lineCount === 1 ? "" : "s"}.${overrideNote} Run a projection to price the ETC.`,
    });
  } catch (error) {
    console.error("Cost remaining-work create error", error);
    return NextResponse.json({ error: "Unable to save this remaining work." }, { status: 500 });
  }
}
