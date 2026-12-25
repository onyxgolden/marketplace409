import { NextResponse } from "next/server";
import {
  RECONCILIATION_STATUS_LABELS,
  enrichReconcilable,
  priceDailyLogLines,
  validateLogLineInput,
  validateReconciliationPatch,
} from "@/domains/cost-tracking/costDailyLogs";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../../../../costRouteShared";
import { loadDailyLog, loadLogLines, snapshotRates, todayText } from "../../../../dailyLogShared";

// PATCH one daily log line. Two kinds of edit, never mixed in one call:
//   * pricing fields (hours/days/quantity/label/override...) -- only
//     while the line is still ESTIMATED; repriced from the log's pinned
//     snapshot. Once billed, the estimate is frozen: move the line
//     back to estimated first if the estimate itself was wrong.
//   * reconciliation fields (status/billed amount/date/invoice ref/
//     reconciled date) -- estimated -> billed -> reconciled, backward
//     moves clear later fields (correction path).
// DELETE removes the line (everything editable incl. delete).

const RECONCILIATION_FIELDS = [
  "status", "billedAmount", "billed_amount", "billedDate", "billed_date",
  "reconciledDate", "reconciled_date", "invoiceRef", "invoice_ref",
];

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { logId, lineId } = await params;
    const body = await request.json().catch(() => ({}));
    const hasReconciliation = RECONCILIATION_FIELDS.some((field) => field in body);
    const pricingBody = { ...body };
    for (const field of RECONCILIATION_FIELDS) delete pricingBody[field];
    delete pricingBody.kind;
    const hasPricing = Object.keys(pricingBody).length > 0;
    if (hasReconciliation && hasPricing) {
      return NextResponse.json(
        { error: "Save the line changes and the billing/reconciliation change separately, so the estimate being billed is the one on record." },
        { status: 400 },
      );
    }
    if (!hasReconciliation && !hasPricing) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const log = await loadDailyLog(authenticated, logId);
    if (log.missingTable) return notAppliedResponse();
    if (log.error) throw log.error;
    if (!log.data) return NextResponse.json({ error: "Daily log not found." }, { status: 404 });
    const siblings = await loadLogLines(authenticated, logId);
    if (siblings.missingTable) return notAppliedResponse();
    if (siblings.error) throw siblings.error;
    const existing = siblings.data.find((line) => line.id === lineId);
    if (!existing) return NextResponse.json({ error: "Daily log line not found." }, { status: 404 });

    const now = new Date().toISOString();
    let patch;
    let message;
    if (hasReconciliation) {
      const result = validateReconciliationPatch(existing, body, { today: todayText() });
      if (!result.ok) {
        return NextResponse.json({ error: Object.values(result.errors)[0], errors: result.errors }, { status: 400 });
      }
      patch = result.value;
      const enriched = enrichReconcilable({ ...existing, ...patch });
      const varianceNote = enriched.varianceAmount === null
        ? ""
        : ` Billed ${money(existing.billed_amount ?? patch.billed_amount)} vs estimated ${money(existing.estimated_amount)} — variance ${money(enriched.varianceAmount)}${enriched.variancePct === null ? "" : ` (${enriched.variancePct}%)`}.`;
      message = `Saved "${existing.label}" as ${RECONCILIATION_STATUS_LABELS[patch.status]}.${varianceNote}`;
    } else {
      if (existing.status !== "estimated") {
        return NextResponse.json(
          { error: `"${existing.label}" is already ${RECONCILIATION_STATUS_LABELS[existing.status].toLowerCase()}, so its estimate is frozen for variance. Move it back to estimated first if the estimate itself was wrong.` },
          { status: 400 },
        );
      }
      const mergedInput = { ...existing, ...pricingBody };
      const { ok, errors, value } = validateLogLineInput(existing.kind, mergedInput);
      if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
      const context = siblings.data.map((line) => (line.id === lineId ? { ...value, id: lineId } : line));
      const priced = priceDailyLogLines(context, snapshotRates(log.data));
      const repriced = priced.lines.find((line) => line.id === lineId);
      if (!repriced) {
        return NextResponse.json(
          { error: `This line cannot be priced yet: ${priced.errors.join(" ")}`, errors: priced.errors },
          { status: 400 },
        );
      }
      const { id: _ignored, ...lineFields } = repriced;
      patch = lineFields;
      const manualNote = repriced.estimate_source === "manual_override" ? " (manual estimated amount)" : "";
      message = `Saved ${existing.kind} line "${value.label}" — estimated ${money(repriced.estimated_amount)}${manualNote}.`;
    }

    const { data, error } = await authenticated.supabaseClient
      .from("cost_daily_log_lines")
      .update({ ...patch, updated_by: authenticated.user.id, updated_at: now })
      .eq("id", lineId)
      .eq("daily_log_id", logId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, label, status, estimated_amount, billed_amount")
      .maybeSingle();
    if (error) {
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json({ error: "That line does not add up — the status has to match the billed amount and dates. Adjust and try again." }, { status: 400 });
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That daily log was not found." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Daily log line not found." }, { status: 404 });
    return NextResponse.json({ success: true, message });
  } catch (error) {
    console.error("Cost daily log line update error", error);
    return NextResponse.json({ error: "Unable to update this daily log line." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { logId, lineId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_daily_log_lines")
      .delete()
      .eq("id", lineId)
      .eq("daily_log_id", logId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, label, kind, status, estimated_amount")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Daily log line not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted ${data.kind} line "${data.label}" (${RECONCILIATION_STATUS_LABELS[data.status] || data.status}, estimated ${money(data.estimated_amount)}).`,
    });
  } catch (error) {
    console.error("Cost daily log line delete error", error);
    return NextResponse.json({ error: "Unable to delete this daily log line." }, { status: 500 });
  }
}
