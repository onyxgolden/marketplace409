import { createClient } from "@supabase/supabase-js";

// Service-role client for the Timekeeper export finalizer ONLY
// (#961 fix-forward). tk_finalize_export is granted to service_role
// alone -- a workspace client must never be able to manufacture a
// finalized payroll audit from the begin RPC's returned count and
// snapshot digest -- so the export route verifies the snapshot,
// renders the CSV, hashes the exact bytes, and only then calls the
// finalizer through this client, passing the actor from the verified
// session. This client is never a substitute for auth: the route
// authenticates the user first and fails closed (null here) when
// the service key is not configured, before any export row exists.
export function createTimekeeperExportServiceClient(env = process.env) {
  const url = typeof env.NEXT_PUBLIC_SUPABASE_URL === "string"
    ? env.NEXT_PUBLIC_SUPABASE_URL.trim() : "";
  const key = typeof env.SUPABASE_SERVICE_ROLE_KEY === "string"
    ? env.SUPABASE_SERVICE_ROLE_KEY.trim() : "";
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
