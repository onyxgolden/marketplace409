import { NextResponse } from "next/server";
import {
  LOG_LINE_KINDS,
  priceDailyLogLines,
  summarizeReconciliation,
  validateDailyLogInput,
} from "@/domains/cost-tracking/costDailyLogs";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";
import {
  enrichLogs,
  loadDailyLogs,
  loadLogLines,
  resolveRateBasis,
  todayText,
} from "../dailyLogShared";

// Daily logs: one company, one project + cost code, one date; lines are
// ESTIMATES priced from the pinned rate-table version (snapshot stored
// on the header). GET returns logs with enriched lines (variance,
// effective amount) + the overall reconciliation summary incl. aged
// unreconciled items. POST prices every line before writing; an
// unpriced line refuses the whole log (400) unless a manual estimated
// amount carries it. A line failure rolls the header back.

export async function GET(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const url = new URL(request.url);
    const projectId = url.searchParams.get("projectId");
    const logs = await loadDailyLogs(authenticated, { projectId });
    if (logs.missingTable) return notAppliedResponse();
    if (logs.error) throw logs.error;
    const lines = await loadLogLines(authenticated);
    if (lines.missingTable) return notAppliedResponse();
    if (lines.error) throw lines.error;
    const logIds = new Set(logs.data.map((log) => log.id));
    const scopedLines = lines.data.filter((line) => logIds.has(line.daily_log_id));
    const enriched = enrichLogs(logs.data, scopedLines, { asOfDate: todayText() });
    const logById = new Map(logs.data.map((log) => [log.id, log]));
    const summary = summarizeReconciliation(
      scopedLines.map((line) => ({
        ...line,
        company_name: logById.get(line.daily_log_id)?.company_name,
        log_date: logById.get(line.daily_log_id)?.log_date,
      })),
      { asOfDate: todayText() },
    );
    return NextResponse.json({ success: true, dailyLogs: enriched, summary });
  } catch (error) {
    console.error("Cost daily log list error", error);
    return NextResponse.json({ error: "Unable to load daily logs." }, { status: 500 });
  }
}

export async function insertLogLines(authenticated, logId, pricedLines) {
  const now = new Date().toISOString();
  for (const line of pricedLines) {
    const row = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_daily_log_line_${crypto.randomUUID()}`,
      daily_log_id: logId,
      ...line,
      status: "estimated",
      billed_amount: null,
      billed_date: null,
      invoice_ref: null,
      reconciled_date: null,
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_daily_log_lines").insert(row);
    if (error) return { error };
  }
  return {};
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value, lines } = validateDailyLogInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const flatLines = LOG_LINE_KINDS.flatMap((kind) => lines[kind] || []);
    const manualOnly = flatLines.every(
      (line) => line.estimated_amount_override !== null && line.estimated_amount_override !== undefined,
    );
    const basis = await resolveRateBasis(authenticated, {
      rateTableId: value.rate_table_id,
      companyName: value.company_name,
      asOfDate: value.log_date,
      manualOnly,
    });
    if (basis.missingTable) return notAppliedResponse();
    if (basis.error) throw basis.error;
    if (basis.refusal) return NextResponse.json({ error: basis.refusal }, { status: 400 });

    const priced = priceDailyLogLines(flatLines, basis.rates);
    if (!priced.ok) {
      return NextResponse.json(
        { error: `This daily log cannot be priced yet: ${priced.errors.join(" ")}`, errors: priced.errors },
        { status: 400 },
      );
    }

    const now = new Date().toISOString();
    const header = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_daily_log_${crypto.randomUUID()}`,
      ...value,
      ...basis.basis,
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_daily_logs").insert(header);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project, cost code, work package, or rate table was not found." }, { status: 400 });
      }
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json({ error: "That daily log does not add up. Check the company and date and try again." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const lineResult = await insertLogLines(authenticated, header.id, priced.lines);
    if (lineResult.error) {
      await authenticated.supabaseClient
        .from("cost_daily_logs")
        .delete()
        .eq("id", header.id)
        .eq("owner_id", authenticated.effectiveOwnerId);
      if (isMissingTable(lineResult.error)) return notAppliedResponse();
      if (lineResult.error.code === CHECK_VIOLATION || lineResult.error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "One of those daily log lines does not add up. Check the hours, days, and quantities and try again." }, { status: 400 });
      }
      throw lineResult.error;
    }
    const basisNote = basis.rateTable
      ? ` Priced from "${basis.rateTable.name}" (${basis.rateTable.company_name}, effective ${basis.rateTable.effective_date}) — pinned, later rate edits will not reprice it.`
      : " Priced by manual estimated amounts (labeled manual).";
    const warning = priced.warnings.length ? ` Heads up: ${priced.warnings.join(" ")}` : "";
    return NextResponse.json({
      success: true,
      dailyLogId: header.id,
      estimatedTotal: priced.totals.total,
      totals: priced.totals,
      message: `Saved daily log for ${value.company_name} on ${value.log_date}: ${flatLines.length} line${flatLines.length === 1 ? "" : "s"}, estimated ${money(priced.totals.total)}.${basisNote}${warning}`,
    });
  } catch (error) {
    console.error("Cost daily log create error", error);
    return NextResponse.json({ error: "Unable to save this daily log." }, { status: 500 });
  }
}
