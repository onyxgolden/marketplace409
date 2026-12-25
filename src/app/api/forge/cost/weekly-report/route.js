import { NextResponse } from "next/server";
import { isValidDateText } from "@/domains/cost-tracking/costRates";
import { latestProjectionsByRemaining } from "@/domains/cost-tracking/costProjection";
import { remainingExposure } from "@/domains/cost-tracking/costCommitments";
import {
  addDays,
  buildWeeklyReport,
  validateWeeklyReportInput,
} from "@/domains/cost-tracking/costDailyLogs";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";
import { loadDailyLogs, loadLogLines, loadRentals, todayText } from "../dailyLogShared";
import { loadProjections } from "../projectionShared";

// Weekly report, generated from the daily logs: week estimated / billed
// / effective actual (billed replaces estimate line by line), manpower
// and equipment summaries, to-date position, estimate-vs-billed
// variance + estimating accuracy, aged unreconciled items, rentals
// active in the week, and projected final = effective actual to date
// + latest pinned ETC vs budget. GET computes live (?weekStartDate=
// YYYY-MM-DD, optional ?projectId=, ?agedThresholdDays=); POST pins a
// snapshot row (generation only -- sending the report is a separate
// Jason-gated step); GET ?snapshots=1 lists pinned snapshots.
// Forecast basis tables (budgets/commitments/projections) degrade to
// null with forecastNotApplied instead of 503ing the whole report.

async function loadForecastBasis(authenticated, projectId) {
  let forecastNotApplied = false;
  let budgetTotal = null;
  let committedRemaining = null;
  let etcTotal = null;

  let budgetQuery = authenticated.supabaseClient
    .from("cost_budget_lines")
    .select("project_id, budget_amount")
    .eq("owner_id", authenticated.effectiveOwnerId);
  if (projectId) budgetQuery = budgetQuery.eq("project_id", projectId);
  const budgets = await budgetQuery;
  if (budgets.error && isMissingTable(budgets.error)) forecastNotApplied = true;
  else if (budgets.error) throw budgets.error;
  else budgetTotal = (budgets.data || []).reduce((sum, row) => sum + (Number(row.budget_amount) || 0), 0);

  let commitmentQuery = authenticated.supabaseClient
    .from("cost_commitments")
    .select("project_id, committed_amount, invoiced_amount, status")
    .eq("owner_id", authenticated.effectiveOwnerId);
  if (projectId) commitmentQuery = commitmentQuery.eq("project_id", projectId);
  const commitments = await commitmentQuery;
  if (commitments.error && isMissingTable(commitments.error)) forecastNotApplied = true;
  else if (commitments.error) throw commitments.error;
  else {
    committedRemaining = (commitments.data || [])
      .reduce((sum, row) => sum + remainingExposure(row), 0);
  }

  const remaining = await authenticated.supabaseClient
    .from("cost_remaining_work")
    .select("id, project_id")
    .eq("owner_id", authenticated.effectiveOwnerId);
  if (remaining.error && isMissingTable(remaining.error)) forecastNotApplied = true;
  else if (remaining.error) throw remaining.error;
  else {
    const projections = await loadProjections(authenticated);
    if (projections.missingTable) forecastNotApplied = true;
    else if (projections.error) throw projections.error;
    else {
      const projectByRemaining = new Map(
        (remaining.data || []).map((row) => [row.id, row.project_id]),
      );
      etcTotal = latestProjectionsByRemaining(projections.data)
        .filter((projection) => !projectId || projectByRemaining.get(projection.remaining_work_id) === projectId)
        .reduce((sum, projection) => sum + (Number(projection.etc_amount) || 0), 0);
    }
  }
  return { budgetTotal, committedRemaining, etcTotal, forecastNotApplied };
}

async function computeReport(authenticated, { weekStartDate, projectId, agedThresholdDays }) {
  const logs = await loadDailyLogs(authenticated, { projectId });
  if (logs.missingTable) return { missingTable: true };
  if (logs.error) throw logs.error;
  const lines = await loadLogLines(authenticated);
  if (lines.missingTable) return { missingTable: true };
  if (lines.error) throw lines.error;
  const rentals = await loadRentals(authenticated, { projectId });
  if (rentals.missingTable) return { missingTable: true };
  if (rentals.error) throw rentals.error;
  const basis = await loadForecastBasis(authenticated, projectId);
  const logIds = new Set(logs.data.map((log) => log.id));
  const report = buildWeeklyReport({
    weekStartDate,
    projectId,
    logs: logs.data,
    lines: lines.data
      .filter((line) => logIds.has(line.daily_log_id))
      .map((line) => ({ ...line, log_id: line.daily_log_id })),
    rentals: rentals.data,
    budgetTotal: basis.budgetTotal,
    etcTotal: basis.etcTotal,
    committedRemaining: basis.committedRemaining,
    asOfDate: todayText(),
    agedThresholdDays,
  });
  return { report, forecastNotApplied: basis.forecastNotApplied };
}

export async function GET(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const url = new URL(request.url);
    if (url.searchParams.get("snapshots")) {
      const { data, error } = await authenticated.supabaseClient
        .from("cost_weekly_reports")
        .select("*")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .order("week_start_date", { ascending: false });
      if (error) {
        if (isMissingTable(error)) return notAppliedResponse();
        throw error;
      }
      return NextResponse.json({ success: true, weeklyReports: data || [] });
    }
    const weekStartDate = url.searchParams.get("weekStartDate") || addDays(todayText(), -6);
    if (!isValidDateText(weekStartDate)) {
      return NextResponse.json({ error: "Week start date must be a real date (YYYY-MM-DD)." }, { status: 400 });
    }
    const projectId = url.searchParams.get("projectId") || null;
    const agedRaw = Number(url.searchParams.get("agedThresholdDays"));
    const agedThresholdDays = Number.isFinite(agedRaw) && agedRaw >= 0 ? Math.trunc(agedRaw) : undefined;
    const result = await computeReport(authenticated, { weekStartDate, projectId, agedThresholdDays });
    if (result.missingTable) return notAppliedResponse();
    return NextResponse.json({
      success: true,
      report: result.report,
      forecastNotApplied: result.forecastNotApplied,
    });
  } catch (error) {
    console.error("Cost weekly report error", error);
    return NextResponse.json({ error: "Unable to build the weekly report." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateWeeklyReportInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const result = await computeReport(authenticated, {
      weekStartDate: value.week_start_date,
      projectId: value.project_id,
      agedThresholdDays: undefined,
    });
    if (result.missingTable) return notAppliedResponse();
    const row = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_weekly_report_${crypto.randomUUID()}`,
      project_id: value.project_id,
      week_start_date: value.week_start_date,
      week_end_date: addDays(value.week_start_date, 6),
      report: result.report,
      notes: value.notes,
      created_by: authenticated.user.id,
      created_at: new Date().toISOString(),
    };
    const { error } = await authenticated.supabaseClient.from("cost_weekly_reports").insert(row);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project was not found." }, { status: 400 });
      }
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json({ error: "That weekly report does not add up. Check the week start date and try again." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const { week, forecast } = result.report;
    const projectedNote = forecast.projectedFinal === null
      ? ""
      : ` Projected final ${money(forecast.projectedFinal)}${forecast.budgetTotal === null ? "" : ` vs budget ${money(forecast.budgetTotal)}`}.`;
    return NextResponse.json({
      success: true,
      weeklyReportId: row.id,
      report: result.report,
      message: `Saved weekly report for ${value.week_start_date} to ${row.week_end_date}: effective actual ${money(week.effectiveActual)} (${money(week.stillEstimatedAmount)} still estimated).${projectedNote}`,
    });
  } catch (error) {
    console.error("Cost weekly report create error", error);
    return NextResponse.json({ error: "Unable to save the weekly report." }, { status: 500 });
  }
}
