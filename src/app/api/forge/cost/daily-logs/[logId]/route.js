import { NextResponse } from "next/server";
import { priceDailyLogLines, validateDailyLogInput } from "@/domains/cost-tracking/costDailyLogs";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../../costRouteShared";
import {
  loadDailyLog,
  loadLogLines,
  resolveRateBasis,
} from "../../dailyLogShared";

// PATCH edits the log header. Changing company, log date, or rate
// table re-pins the pricing basis and reprices only the lines still
// ESTIMATED; billed/reconciled lines keep their frozen estimate (that
// is what estimate-vs-billed variance measures). DELETE removes the
// log and its lines (cascade).

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { logId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateDailyLogInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const existing = await loadDailyLog(authenticated, logId);
    if (existing.missingTable) return notAppliedResponse();
    if (existing.error) throw existing.error;
    if (!existing.data) return NextResponse.json({ error: "Daily log not found." }, { status: 404 });
    const log = existing.data;

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const merged = { ...log, ...value };
    const basisChanged = ("rate_table_id" in value && value.rate_table_id !== log.rate_table_id)
      || ("company_name" in value && value.company_name !== log.company_name)
      || ("log_date" in value && value.log_date !== log.log_date);

    let patch = { ...value };
    let repricedLines = [];
    if (basisChanged) {
      const lines = await loadLogLines(authenticated, logId);
      if (lines.missingTable) return notAppliedResponse();
      if (lines.error) throw lines.error;
      const estimatedLines = lines.data.filter((line) => line.status === "estimated");
      const manualOnly = estimatedLines.every(
        (line) => line.estimated_amount_override !== null && line.estimated_amount_override !== undefined,
      );
      const basis = await resolveRateBasis(authenticated, {
        rateTableId: merged.rate_table_id,
        companyName: merged.company_name,
        asOfDate: merged.log_date,
        manualOnly,
      });
      if (basis.missingTable) return notAppliedResponse();
      if (basis.error) throw basis.error;
      if (basis.refusal) return NextResponse.json({ error: basis.refusal }, { status: 400 });
      // Price every line for operator-guard context; store only the
      // still-estimated ones.
      const priced = priceDailyLogLines(lines.data, basis.rates);
      const estimatedIds = new Set(estimatedLines.map((line) => line.id));
      const failures = priced.ok ? [] : priced.errors;
      repricedLines = priced.lines.filter((line) => estimatedIds.has(line.id));
      if (failures.length && repricedLines.length !== estimatedLines.length) {
        return NextResponse.json(
          { error: `Re-pinning would leave lines unpriced: ${failures.join(" ")}`, errors: failures },
          { status: 400 },
        );
      }
      patch = { ...patch, ...basis.basis };
    }

    const now = new Date().toISOString();
    const { data, error } = await authenticated.supabaseClient
      .from("cost_daily_logs")
      .update({ ...patch, updated_by: authenticated.user.id, updated_at: now })
      .eq("id", logId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, company_name, log_date")
      .maybeSingle();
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
    if (!data) return NextResponse.json({ error: "Daily log not found." }, { status: 404 });

    for (const line of repricedLines) {
      const { error: lineError } = await authenticated.supabaseClient
        .from("cost_daily_log_lines")
        .update({
          estimated_amount: line.estimated_amount,
          estimate_source: line.estimate_source,
          estimate_breakdown: line.estimate_breakdown,
          updated_by: authenticated.user.id,
          updated_at: now,
        })
        .eq("id", line.id)
        .eq("owner_id", authenticated.effectiveOwnerId)
        .select("id")
        .maybeSingle();
      if (lineError) {
        if (isMissingTable(lineError)) return notAppliedResponse();
        throw lineError;
      }
    }
    const repriceNote = basisChanged
      ? ` Re-pinned the rate basis and repriced ${repricedLines.length} still-estimated line${repricedLines.length === 1 ? "" : "s"}; billed lines kept their frozen estimate.`
      : "";
    return NextResponse.json({
      success: true,
      message: `Saved daily log for ${merged.company_name} on ${merged.log_date}.${repriceNote}`,
    });
  } catch (error) {
    console.error("Cost daily log update error", error);
    return NextResponse.json({ error: "Unable to update this daily log." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { logId } = await params;
    const lines = await loadLogLines(authenticated, logId);
    if (lines.missingTable) return notAppliedResponse();
    if (lines.error) throw lines.error;
    const estimatedTotal = lines.data.reduce((sum, line) => sum + (Number(line.estimated_amount) || 0), 0);
    const { data, error } = await authenticated.supabaseClient
      .from("cost_daily_logs")
      .delete()
      .eq("id", logId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, company_name, log_date")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Daily log not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted the ${data.company_name} daily log for ${data.log_date} and its ${lines.data.length} line${lines.data.length === 1 ? "" : "s"} (estimated ${money(estimatedTotal)}).`,
    });
  } catch (error) {
    console.error("Cost daily log delete error", error);
    return NextResponse.json({ error: "Unable to delete this daily log." }, { status: 500 });
  }
}
