import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  hoursToHundredths, isValidDateString,
} from "@/domains/timekeeper/timekeeper";
import {
  UNIQUE_VIOLATION, isMissing, loadRow, loadTable, newId, notAppliedResponse,
  recomputeWorkerWeek,
} from "../timekeeperRouteShared";

// Validate a bulk crew-sheet entry list against the job's roster/crafts.
// Returns { error } or { rows } ready to insert (provisional split =
// all ST; recomputeWorkerWeek then applies daily/weekly/7th-day rules).
export function validateEntryList(entries, { workers, crafts, workDate }) {
  if (!Array.isArray(entries)) return { error: "Entries must be a list." };
  const workerById = new Map(workers.map((worker) => [worker.id, worker]));
  const craftIds = new Set(crafts.map((craft) => craft.id));
  const dayTotals = new Map();
  const rows = [];
  for (const entry of entries) {
    const worker = workerById.get(entry?.workerId ?? entry?.worker_id);
    if (!worker) return { error: "One of those workers is not on this job." };
    const craftId = entry.craftId ?? entry.craft_id ?? worker.craft_id;
    if (!craftIds.has(craftId)) return { error: "One of those crafts is not on this job." };
    const costCode = typeof entry.costCode === "string"
      ? entry.costCode.trim() : String(entry.cost_code || "").trim();
    if (!costCode) return { error: `Give ${worker.full_name} a cost code.` };
    const hundredths = hoursToHundredths(entry.hours);
    if (hundredths === null) {
      return { error: `${worker.full_name}: hours must be above 0, at most 24, two decimals.` };
    }
    const total = (dayTotals.get(worker.id) || 0) + hundredths;
    if (total > 2400) return { error: `${worker.full_name} totals more than 24 hours that day.` };
    dayTotals.set(worker.id, total);
    rows.push({
      worker_id: worker.id, craft_id: craftId, work_date: workDate,
      cost_code: costCode, hours: hundredths / 100,
      st_hundredths: hundredths, ot_hundredths: 0, dt_hundredths: 0,
      source: "manual",
    });
  }
  return { rows };
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const body = await request.json().catch(() => ({}));
    const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
    if (!jobId) return NextResponse.json({ error: "Pick the job first." }, { status: 400 });
    const job = await loadRow(authenticated.supabaseClient, ownerId, "tk_jobs", jobId);
    if (job.missing) return notAppliedResponse();
    if (!job.row) return NextResponse.json({ error: "That job was not found." }, { status: 404 });
    const workDate = typeof body.workDate === "string" ? body.workDate.trim() : "";
    if (!isValidDateString(workDate)) {
      return NextResponse.json({ error: "Pick a real work date." }, { status: 400 });
    }
    const crewName = typeof body.crewName === "string" ? body.crewName.trim() : "";
    if (!crewName) return NextResponse.json({ error: "Name the crew (e.g. Crew A)." }, { status: 400 });

    const [workers, crafts] = await Promise.all([
      loadTable(authenticated.supabaseClient, ownerId, "tk_workers"),
      loadTable(authenticated.supabaseClient, ownerId, "tk_crafts"),
    ]);
    if (!workers || !crafts) return notAppliedResponse();
    const validated = validateEntryList(body.entries || [], {
      workers: workers.filter((worker) => worker.job_id === jobId),
      crafts: crafts.filter((craft) => craft.job_id === jobId),
      workDate,
    });
    if (validated.error) return NextResponse.json({ error: validated.error }, { status: 400 });

    const now = new Date().toISOString();
    const timesheet = {
      owner_id: ownerId, id: newId("tk_timesheet"), job_id: jobId,
      work_date: workDate, crew_name: crewName,
      foreman_name: typeof body.foremanName === "string"
        ? body.foremanName.trim() || null : null,
      status: "draft", approved_by: null, approved_at: null,
      locked_by: null, locked_at: null, created_at: now, updated_at: now,
    };
    const { error: sheetError } = await authenticated.supabaseClient
      .from("tk_timesheets").insert(timesheet);
    if (sheetError) {
      if (sheetError.code === UNIQUE_VIOLATION) {
        return NextResponse.json({
          error: `${crewName} already has a crew sheet for ${workDate}. Open that one instead.`,
        }, { status: 409 });
      }
      if (isMissing(sheetError)) return notAppliedResponse();
      throw sheetError;
    }
    if (validated.rows.length) {
      const rows = validated.rows.map((row) => ({
        owner_id: ownerId, id: newId("tk_entry"), timesheet_id: timesheet.id,
        ...row, created_at: now, updated_at: now,
      }));
      const { error: entryError } = await authenticated.supabaseClient
        .from("tk_time_entries").insert(rows);
      if (entryError) {
        if (isMissing(entryError)) return notAppliedResponse();
        throw entryError;
      }
      for (const workerId of new Set(rows.map((row) => row.worker_id))) {
        const recomputed = await recomputeWorkerWeek(
          authenticated.supabaseClient, ownerId, job.row, workerId, workDate);
        if (recomputed.missing) return notAppliedResponse();
      }
    }
    return NextResponse.json({
      success: true, timesheetId: timesheet.id,
      message: `Saved crew sheet ${crewName} for ${workDate} with ${validated.rows.length} entr${validated.rows.length === 1 ? "y" : "ies"}.`,
    });
  } catch (error) {
    console.error("Timekeeper timesheet create error", error);
    return NextResponse.json({ error: "Unable to save this crew sheet." }, { status: 500 });
  }
}
