import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateCraftInput } from "@/domains/timekeeper/timekeeper";
import {
  FK_VIOLATION, UNIQUE_VIOLATION, isMissing, loadRow, loadTable, notAppliedResponse,
} from "../../timekeeperRouteShared";

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { craftId } = await params;
    const ownerId = authenticated.effectiveOwnerId;
    const found = await loadRow(authenticated.supabaseClient, ownerId, "tk_crafts", craftId);
    if (found.missing) return notAppliedResponse();
    if (!found.row) return NextResponse.json({ error: "That craft was not found." }, { status: 404 });
    const body = await request.json().catch(() => ({}));
    const merged = {
      code: found.row.code, name: found.row.name,
      rateCents: found.row.rate_cents, burdenPct: Number(found.row.burden_pct),
      ...body,
    };
    const { ok, errors, value } = validateCraftInput(merged);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const { error } = await authenticated.supabaseClient
      .from("tk_crafts")
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq("owner_id", ownerId)
      .eq("id", craftId);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `Craft ${value.code} already exists on this job.` }, { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({ success: true, message: `Saved craft ${value.code}.` });
  } catch (error) {
    console.error("Timekeeper craft update error", error);
    return NextResponse.json({ error: "Unable to save this craft." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { craftId } = await params;
    const ownerId = authenticated.effectiveOwnerId;
    const found = await loadRow(authenticated.supabaseClient, ownerId, "tk_crafts", craftId);
    if (found.missing) return notAppliedResponse();
    if (!found.row) return NextResponse.json({ error: "That craft was not found." }, { status: 404 });
    const workers = await loadTable(authenticated.supabaseClient, ownerId, "tk_workers");
    if (!workers) return notAppliedResponse();
    const inUse = workers.filter((row) => row.craft_id === craftId).length;
    if (inUse) {
      return NextResponse.json({
        error: `${inUse} worker(s) are on craft ${found.row.code}. Move them first, then delete.`,
      }, { status: 409 });
    }
    const { error } = await authenticated.supabaseClient
      .from("tk_crafts")
      .delete()
      .eq("owner_id", ownerId)
      .eq("id", craftId);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "Time entries still use this craft, so it cannot be deleted." },
          { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true, message: `Deleted craft ${found.row.code} ${found.row.name}.`,
    });
  } catch (error) {
    console.error("Timekeeper craft delete error", error);
    return NextResponse.json({ error: "Unable to delete this craft." }, { status: 500 });
  }
}
