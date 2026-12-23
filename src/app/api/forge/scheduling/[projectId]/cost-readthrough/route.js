import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { loadProjectRelational } from "../../scheduleProjectAssembly";
import { getProjectCostReadThrough, listAssignablePackages } from "@/application/scheduling/schedulingCostReadThrough";

async function authenticatedContext() {
  return createAuthenticatedForgeApplication({ appKey: "scheduler" });
}

// READ-ONLY. Cost data is owner-only, same convention as cost-rollup/route.js (SCHED-05 -- no
// public-select on any cost table, so a non-owner viewing the shared "example" project's dates/CPM
// never sees cost here either, just a 404 like every other cost route). This route never writes
// anything -- the figures it returns are computed fresh every call from schedule_blocks/
// schedule_wbs_nodes, schedule_work_package_assignments, and the Work Package Builder's own
// change-order math (getChangeOrderSummary) -- nothing here is persisted or cached.
export async function GET(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { projectId } = await params;

    const relational = await loadProjectRelational(authenticated.supabaseClient, projectId);
    if (!relational.project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
    if (relational.project.owner_id !== authenticated.effectiveOwnerId) {
      return NextResponse.json({ error: "You don't own this project." }, { status: 404 });
    }

    const [readThrough, assignable] = await Promise.all([
      getProjectCostReadThrough(authenticated.supabaseClient, {
        ownerId: authenticated.effectiveOwnerId,
        blocks: relational.blocks,
        wbsNodes: relational.wbsNodes,
      }),
      listAssignablePackages(authenticated.supabaseClient, { ownerId: authenticated.effectiveOwnerId }),
    ]);

    return NextResponse.json({
      success: true,
      notApplied: readThrough.notApplied ?? false,
      rollup: readThrough.result,
      assignablePackages: assignable.packages,
    });
  } catch (error) {
    console.error("Scheduling cost read-through error", error);
    return NextResponse.json({ error: "Unable to compute the cost read-through for this project." }, { status: 500 });
  }
}
