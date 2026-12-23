import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { resolveOwnedBlock } from "../../../../scheduleProjectAssembly";
import { assignBlockToPackage, unassignBlock } from "@/application/scheduling/schedulingCostReadThrough";

async function authenticatedContext() {
  return createAuthenticatedForgeApplication({ appKey: "scheduler" });
}

// Link only -- these two handlers never write a cost figure. PUT replaces whatever package this
// activity was linked to (the migration's unique(owner_id, block_id) + the service's upsert keep
// it to exactly one link, never a stray second one left behind by a reassignment). DELETE removes
// the link entirely (the activity reads as unassigned -- no cost, not zero cost).
export async function PUT(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { projectId, taskCode } = await params;
    const body = await request.json().catch(() => ({}));
    if (typeof body.workPackageId !== "string" || !body.workPackageId) {
      return NextResponse.json({ error: "A work package is required." }, { status: 400 });
    }

    const block = await resolveOwnedBlock(authenticated.supabaseClient, authenticated.effectiveOwnerId, projectId, taskCode);
    if (!block) return NextResponse.json({ error: "Activity not found, or you don't own this project." }, { status: 404 });

    const result = await assignBlockToPackage(authenticated.supabaseClient, {
      ownerId: authenticated.effectiveOwnerId, blockId: block.id, workPackageId: body.workPackageId,
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.httpStatus });
    return NextResponse.json({ success: true, assignment: result.assignment });
  } catch (error) {
    console.error("Scheduling cost read-through assignment error", error);
    return NextResponse.json({ error: "Unable to assign this activity to a work package." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { projectId, taskCode } = await params;

    const block = await resolveOwnedBlock(authenticated.supabaseClient, authenticated.effectiveOwnerId, projectId, taskCode);
    if (!block) return NextResponse.json({ error: "Activity not found, or you don't own this project." }, { status: 404 });

    const result = await unassignBlock(authenticated.supabaseClient, { ownerId: authenticated.effectiveOwnerId, blockId: block.id });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.httpStatus });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Scheduling cost read-through unassign error", error);
    return NextResponse.json({ error: "Unable to remove this activity's work package link." }, { status: 500 });
  }
}
