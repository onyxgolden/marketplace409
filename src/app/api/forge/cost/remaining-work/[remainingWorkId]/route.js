import { NextResponse } from "next/server";
import { LINE_TABLES, validateRemainingWorkInput } from "@/domains/cost-tracking/costProjection";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../../costRouteShared";
import { loadRemainingWork } from "../../projectionShared";
import { insertLines } from "../route";

// PATCH edits the header; when line arrays are present they replace the
// stored lines of that kind wholesale (delete + insert). DELETE removes
// header + lines (cascade), refused while pinned projections reference
// it -- delete the projections first so history is never orphaned.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { remainingWorkId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value, lines } = validateRemainingWorkInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const hasLines = ["manpower", "equipment", "material"].some((kind) => kind in lines);
    if (Object.keys(value).length === 0 && !hasLines) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const existing = await loadRemainingWork(authenticated, remainingWorkId);
    if (existing.missingTable) return notAppliedResponse();
    if (existing.error) throw existing.error;
    if (!existing.data) return NextResponse.json({ error: "Remaining work not found." }, { status: 404 });

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    if (Object.keys(value).length > 0) {
      const patch = { ...value, updated_by: authenticated.user.id, updated_at: new Date().toISOString() };
      const { data, error } = await authenticated.supabaseClient
        .from("cost_remaining_work")
        .update(patch)
        .eq("id", remainingWorkId)
        .eq("owner_id", authenticated.effectiveOwnerId)
        .select("id, etc_override_amount")
        .maybeSingle();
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
      if (!data) return NextResponse.json({ error: "Remaining work not found." }, { status: 404 });
    }

    for (const kind of ["manpower", "equipment", "material"]) {
      if (!(kind in lines)) continue;
      const { error: deleteError } = await authenticated.supabaseClient
        .from(LINE_TABLES[kind])
        .delete()
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("remaining_work_id", remainingWorkId);
      if (deleteError) {
        if (isMissingTable(deleteError)) return notAppliedResponse();
        throw deleteError;
      }
    }
    const lineResult = await insertLines(authenticated, remainingWorkId, lines);
    if (lineResult.error) {
      if (isMissingTable(lineResult.error)) return notAppliedResponse();
      if (lineResult.error.code === CHECK_VIOLATION || lineResult.error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "One of those remaining-work lines does not add up. Check the hours, days, and quantities and try again." }, { status: 400 });
      }
      throw lineResult.error;
    }
    return NextResponse.json({
      success: true,
      message: "Saved remaining work. Run a new projection to reprice the ETC — pinned projections keep their snapshot.",
    });
  } catch (error) {
    console.error("Cost remaining-work update error", error);
    return NextResponse.json({ error: "Unable to update this remaining work." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { remainingWorkId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_remaining_work")
      .delete()
      .eq("id", remainingWorkId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, etc_override_amount")
      .maybeSingle();
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "This remaining work has pinned projections. Delete those projections first, then delete the remaining work." },
          { status: 409 },
        );
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Remaining work not found." }, { status: 404 });
    const overrideNote = data.etc_override_amount !== null && data.etc_override_amount !== undefined
      ? ` (manual ETC override ${money(data.etc_override_amount)})`
      : "";
    return NextResponse.json({ success: true, message: `Deleted the remaining work${overrideNote} and its lines.` });
  } catch (error) {
    console.error("Cost remaining-work delete error", error);
    return NextResponse.json({ error: "Unable to delete this remaining work." }, { status: 500 });
  }
}
