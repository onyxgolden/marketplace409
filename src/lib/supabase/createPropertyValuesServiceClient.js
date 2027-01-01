import { createClient } from "@supabase/supabase-js";

// Service-role client for RentCast property values ONLY (#994
// fix-forward). Quota reservation and provider-estimate
// persistence are granted to service_role alone -- an
// authenticated caller must never be able to fabricate a
// 'rentcast' estimate/history row or burn the shared billing
// quota by direct RPC -- so the route authenticates the user,
// checks the explicit properties.manage write right, binds the
// roster property/address, and only then calls those RPCs through
// this client (the RPCs re-verify actor/property/address in SQL).
// This client is never a substitute for auth: it fails closed
// (null here) when the service key is not configured, before any
// DB/quota/network work.
export function createPropertyValuesServiceClient(env = process.env) {
  const url = typeof env.NEXT_PUBLIC_SUPABASE_URL === "string"
    ? env.NEXT_PUBLIC_SUPABASE_URL.trim() : "";
  const key = typeof env.SUPABASE_SERVICE_ROLE_KEY === "string"
    ? env.SUPABASE_SERVICE_ROLE_KEY.trim() : "";
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
