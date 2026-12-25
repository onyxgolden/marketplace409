import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";

// Shared plumbing for Cost Tracking transaction/budget routes. Same rules as
// the cost-code routes: auth via createAuthenticatedForgeApplication, every
// query filtered by effectiveOwnerId (RLS has_workspace_access behind it),
// plain-words messages, 503 notApplied until the migration is applied.
// No appKey gate yet (no "cost" entitlement exists) -- flagged in docs.

export const UNIQUE_VIOLATION = "23505";
export const FK_VIOLATION = "23503";
export const CHECK_VIOLATION = "23514";
export const MISSING_TABLE = "42P01";

export async function authenticatedContext() {
  return createAuthenticatedForgeApplication();
}

export function notAppliedResponse() {
  return NextResponse.json(
    { error: "Cost Tracking is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

export function isMissingTable(error) {
  return error && error.code === MISSING_TABLE;
}

// Verify each referenced record exists in this workspace before writing, so
// the refusal names what was not found instead of a raw FK error. The
// composite FKs are the guarantee behind this check. Only fields present in
// `value` are checked (PATCH). Returns { error } plain-words string, or
// { missingTable: true }, or {} when everything referenced exists.
export async function checkReferences(authenticated, value) {
  const checks = [
    ["project_id", "forge_projects", "That project was not found."],
    ["cost_code_id", "cost_codes", "That cost code was not found."],
    ["work_package_id", "forge_work_packages", "That work package was not found."],
    ["rate_table_id", "cost_rate_tables", "That rate table was not found."],
    ["remaining_work_id", "cost_remaining_work", "That remaining-work record was not found."],
  ];
  for (const [field, table, message] of checks) {
    if (!(field in value) || !value[field]) continue;
    const { data, error } = await authenticated.supabaseClient
      .from(table)
      .select("id")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("id", value[field])
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return { missingTable: true };
      throw error;
    }
    if (!data) return { error: message };
  }
  return {};
}

export function money(amount) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number(amount) || 0);
}

export const FK_RESTRICT_MESSAGE =
  "That record is still in use by other cost records. Delete or move those first, then try again.";
