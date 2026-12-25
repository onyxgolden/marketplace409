import { NextResponse } from "next/server";
import { priceDailyLogLines, validateLogLineInput } from "@/domains/cost-tracking/costDailyLogs";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../../../costRouteShared";
import { loadDailyLog, loadLogLines, snapshotRates } from "../../../dailyLogShared";
import { insertLogLines } from "../../route";

// POST adds one line to a daily log, priced from the log's pinned rate
// snapshot (sibling lines included so the operator double-count guard
// sees the whole day). Unpriced lines refuse (400) unless a manual
// estimated amount carries them.

export async function POST(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { logId } = await params;
    const body = await request.json().catch(() => ({}));
    const kind = typeof body.kind === "string" ? body.kind.trim() : "";
    const { ok, errors, value } = validateLogLineInput(kind, body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const log = await loadDailyLog(authenticated, logId);
    if (log.missingTable) return notAppliedResponse();
    if (log.error) throw log.error;
    if (!log.data) return NextResponse.json({ error: "Daily log not found." }, { status: 404 });

    const siblings = await loadLogLines(authenticated, logId);
    if (siblings.missingTable) return notAppliedResponse();
    if (siblings.error) throw siblings.error;

    const priced = priceDailyLogLines([...siblings.data, value], snapshotRates(log.data));
    const newLine = priced.lines[priced.lines.length - 1];
    if (!priced.ok || !newLine || newLine.label !== value.label || newLine.kind !== value.kind) {
      return NextResponse.json(
        { error: `This line cannot be priced yet: ${priced.errors.join(" ")}`, errors: priced.errors },
        { status: 400 },
      );
    }
    const result = await insertLogLines(authenticated, logId, [newLine]);
    if (result.error) {
      if (isMissingTable(result.error)) return notAppliedResponse();
      if (result.error.code === CHECK_VIOLATION || result.error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That daily log line does not add up. Check the hours, days, and quantities and try again." }, { status: 400 });
      }
      throw result.error;
    }
    const manualNote = newLine.estimate_source === "manual_override" ? " (manual estimated amount)" : "";
    return NextResponse.json({
      success: true,
      estimatedAmount: newLine.estimated_amount,
      message: `Saved ${kind} line "${value.label}" — estimated ${money(newLine.estimated_amount)}${manualNote}.`,
    });
  } catch (error) {
    console.error("Cost daily log line create error", error);
    return NextResponse.json({ error: "Unable to save this daily log line." }, { status: 500 });
  }
}
