import { getWorkPackageDeletionStatus } from "@/application/work-management/workPackages";
import { ok, fail, serverError, workAuth } from "../../_lib/auth.js";

// FR3 (ChatGPT P2): authoritative deletion status for reconciling a
// lost DELETE response. Only the forge_work_package_deletions
// tombstone confirms a deletion; a scoped detail GET 404s for a
// moved package exactly as it does for a deleted one, so the
// client must never read 404 as success. This route deliberately
// does NOT run requirePackageScope -- distinguishing "moved out of
// this scope" from "deleted" is its whole job. The service gates
// on actor === ownerId (deletion is owner-only) and reads only
// owner-scoped rows, so cross-owner ids stay non-disclosing.
export async function GET(request, { params }) {
  try {
    const auth = await workAuth(request);
    if (auth.error) return auth.error;
    if (auth.scopeError) return fail(auth.scopeError);
    const { packageId } = await params;
    const result = await getWorkPackageDeletionStatus(auth.db, {
      ownerId: auth.ownerId, actor: auth.actor, packageId, scope: auth.scope,
    });
    if (!result.ok) return fail(result);
    return ok({
      status: result.status,
      deletion: result.deletion,
      message: result.message,
    });
  } catch (error) {
    return serverError("Work package deletion status error", error);
  }
}
