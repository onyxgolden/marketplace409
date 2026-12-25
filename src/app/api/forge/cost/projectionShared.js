import { RATE_KINDS, RATE_KIND_TABLES } from "@/domains/cost-tracking/costRates";
import { LINE_TABLES } from "@/domains/cost-tracking/costProjection";
import { isMissingTable } from "./costRouteShared";

// Shared loaders for remaining-work / projection routes. Each returns
// { data } or { error } / { missingTable: true } so routes can answer
// 503 notApplied consistently until the migration lands.

export async function loadRemainingWork(authenticated, remainingWorkId) {
  const { data, error } = await authenticated.supabaseClient
    .from("cost_remaining_work")
    .select("*")
    .eq("id", remainingWorkId)
    .eq("owner_id", authenticated.effectiveOwnerId)
    .maybeSingle();
  if (error) return isMissingTable(error) ? { missingTable: true } : { error };
  return { data };
}

export async function loadRemainingLines(authenticated, remainingWorkId) {
  const lines = {};
  for (const kind of RATE_KINDS) {
    const { data, error } = await authenticated.supabaseClient
      .from(LINE_TABLES[kind])
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("remaining_work_id", remainingWorkId)
      .order("created_at");
    if (error) return isMissingTable(error) ? { missingTable: true } : { error };
    lines[kind] = data || [];
  }
  return { data: lines };
}

export async function loadRatesForTable(authenticated, rateTableId) {
  const rates = {};
  for (const kind of RATE_KINDS) {
    const { data, error } = await authenticated.supabaseClient
      .from(RATE_KIND_TABLES[kind])
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("rate_table_id", rateTableId);
    if (error) return isMissingTable(error) ? { missingTable: true } : { error };
    rates[kind] = data || [];
  }
  return { data: rates };
}

export async function loadRateTables(authenticated) {
  const { data, error } = await authenticated.supabaseClient
    .from("cost_rate_tables")
    .select("*")
    .eq("owner_id", authenticated.effectiveOwnerId);
  if (error) return isMissingTable(error) ? { missingTable: true } : { error };
  return { data: data || [] };
}

export async function loadProjections(authenticated, remainingWorkId = null) {
  let query = authenticated.supabaseClient
    .from("cost_projections")
    .select("*")
    .eq("owner_id", authenticated.effectiveOwnerId);
  if (remainingWorkId) query = query.eq("remaining_work_id", remainingWorkId);
  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) return isMissingTable(error) ? { missingTable: true } : { error };
  return { data: data || [] };
}
