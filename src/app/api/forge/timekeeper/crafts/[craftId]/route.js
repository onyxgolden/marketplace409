import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateCraftInput } from "@/domains/timekeeper/timekeeper";
import {
  callTkRpc, loadRow, notAppliedResponse,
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
    const { response } = await callTkRpc(
      authenticated.supabaseClient, "tk_update_craft",
      { p_owner_id: ownerId, p_craft_id: craftId, p_craft: value },
      { duplicateMessage: `Craft ${value.code} already exists on this job.` });
    if (response) return response;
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
    const { data, response } = await callTkRpc(
      authenticated.supabaseClient, "tk_delete_craft",
      { p_owner_id: authenticated.effectiveOwnerId, p_craft_id: craftId });
    if (response) return response;
    return NextResponse.json({
      success: true, message: `Deleted craft ${data.code} ${data.name}.`,
    });
  } catch (error) {
    console.error("Timekeeper craft delete error", error);
    return NextResponse.json({ error: "Unable to delete this craft." }, { status: 500 });
  }
}
