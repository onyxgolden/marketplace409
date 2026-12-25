import { selectRateTable } from "@/domains/cost-tracking/costRates";
import { enrichReconcilable, summarizeReconciliation } from "@/domains/cost-tracking/costDailyLogs";
import { isMissingTable } from "./costRouteShared";
import { loadRateTables, loadRatesForTable } from "./projectionShared";

// Shared loaders + pinned-basis resolution for daily logs, rentals, and
// the weekly report. Basis resolution mirrors projections: explicit
// rateTableId, else the company's latest version effective on/before
// the log/on-rent date. The snapshot (table identity + all rates) is
// stored on the record so later rate edits never reprice it.

export function todayText() {
  return new Date().toISOString().slice(0, 10);
}

export async function resolveRateBasis(authenticated, { rateTableId, companyName, asOfDate, manualOnly = false }) {
  const tables = await loadRateTables(authenticated);
  if (tables.missingTable) return { missingTable: true };
  if (tables.error) return { error: tables.error };
  let rateTable = null;
  if (rateTableId) {
    rateTable = tables.data.find((table) => table.id === rateTableId) || null;
    if (!rateTable) return { refusal: "That rate table was not found." };
  } else if (companyName) {
    rateTable = selectRateTable(tables.data, companyName, asOfDate);
    if (!rateTable && !manualOnly) {
      return {
        refusal: `No ${companyName} rate table is effective on or before ${asOfDate}. Add one, pick a table directly, or price every line with a manual estimated amount.`,
      };
    }
  } else if (!manualOnly) {
    return { refusal: "Name the company so its effective rate table can be pinned, or pick a table directly." };
  }
  let rates = { manpower: [], equipment: [], material: [] };
  if (rateTable) {
    const loaded = await loadRatesForTable(authenticated, rateTable.id);
    if (loaded.missingTable) return { missingTable: true };
    if (loaded.error) return { error: loaded.error };
    rates = loaded.data;
  }
  return {
    rateTable,
    rates,
    basis: {
      rate_table_id: rateTable ? rateTable.id : null,
      rate_table_company: rateTable ? rateTable.company_name : null,
      rate_table_name: rateTable ? rateTable.name : null,
      rate_table_effective_date: rateTable ? rateTable.effective_date : null,
      rate_snapshot: rateTable
        ? {
          rateTable: {
            id: rateTable.id,
            company_name: rateTable.company_name,
            name: rateTable.name,
            effective_date: rateTable.effective_date,
          },
          manpower: rates.manpower,
          equipment: rates.equipment,
          material: rates.material,
        }
        : {},
    },
  };
}

export function snapshotRates(record) {
  const snapshot = record?.rate_snapshot || {};
  return {
    manpower: snapshot.manpower || [],
    equipment: snapshot.equipment || [],
    material: snapshot.material || [],
  };
}

export async function loadDailyLogs(authenticated, { projectId = null } = {}) {
  let query = authenticated.supabaseClient
    .from("cost_daily_logs")
    .select("*")
    .eq("owner_id", authenticated.effectiveOwnerId);
  if (projectId) query = query.eq("project_id", projectId);
  const { data, error } = await query.order("log_date", { ascending: false });
  if (error) return isMissingTable(error) ? { missingTable: true } : { error };
  return { data: data || [] };
}

export async function loadDailyLog(authenticated, logId) {
  const { data, error } = await authenticated.supabaseClient
    .from("cost_daily_logs")
    .select("*")
    .eq("id", logId)
    .eq("owner_id", authenticated.effectiveOwnerId)
    .maybeSingle();
  if (error) return isMissingTable(error) ? { missingTable: true } : { error };
  return { data };
}

export async function loadLogLines(authenticated, logId = null) {
  let query = authenticated.supabaseClient
    .from("cost_daily_log_lines")
    .select("*")
    .eq("owner_id", authenticated.effectiveOwnerId);
  if (logId) query = query.eq("daily_log_id", logId);
  const { data, error } = await query.order("created_at");
  if (error) return isMissingTable(error) ? { missingTable: true } : { error };
  return { data: data || [] };
}

export async function loadRentals(authenticated, { projectId = null } = {}) {
  let query = authenticated.supabaseClient
    .from("cost_equipment_rentals")
    .select("*")
    .eq("owner_id", authenticated.effectiveOwnerId);
  if (projectId) query = query.eq("project_id", projectId);
  const { data, error } = await query.order("on_rent_date", { ascending: false });
  if (error) return isMissingTable(error) ? { missingTable: true } : { error };
  return { data: data || [] };
}

export async function loadRental(authenticated, rentalId) {
  const { data, error } = await authenticated.supabaseClient
    .from("cost_equipment_rentals")
    .select("*")
    .eq("id", rentalId)
    .eq("owner_id", authenticated.effectiveOwnerId)
    .maybeSingle();
  if (error) return isMissingTable(error) ? { missingTable: true } : { error };
  return { data };
}

// Attach enriched lines + per-log reconciliation totals to log headers.
export function enrichLogs(logs, lines, { asOfDate = null } = {}) {
  const linesByLog = new Map((logs || []).map((log) => [log.id, []]));
  for (const line of lines || []) {
    if (linesByLog.has(line.daily_log_id)) linesByLog.get(line.daily_log_id).push(line);
  }
  return (logs || []).map((log) => {
    const logLines = (linesByLog.get(log.id) || []).map(enrichReconcilable);
    const summary = summarizeReconciliation(
      logLines.map((line) => ({ ...line, company_name: log.company_name, log_date: log.log_date })),
      { asOfDate },
    );
    return { ...log, lines: logLines, totals: summary.totals };
  });
}

export function enrichRental(rental) {
  return enrichReconcilable({
    ...rental,
    kind: "equipment",
    label: rental.equipment_type,
    log_date: rental.on_rent_date,
  });
}
