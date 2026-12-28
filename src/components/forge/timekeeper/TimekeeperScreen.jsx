"use client";

// FORGE Timekeeper slice 1 -- turnaround crew sheet, roster, setup,
// export (/forge/timekeeper). 360px-usable, 44px touch targets,
// plain-words confirmations. FORGE computes hours + gross-by-type only;
// no SSNs, no bank data, no tax filing -- ADP/Fingercheck own net pay.
// Synthetic demo crew only until a signed agreement says otherwise.

import { useMemo, useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { OT_PRESETS, addDays } from "@/domains/timekeeper/timekeeper";

const TOUCH = 44;
const styles = {
  wrap: { maxWidth: 1024, margin: "0 auto", padding: 16, boxSizing: "border-box" },
  row: { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" },
  input: {
    minHeight: TOUCH, padding: "8px 10px", borderRadius: 8,
    border: "1px solid #cbd5e1", fontSize: 16, boxSizing: "border-box", width: "100%",
  },
  button: {
    minHeight: TOUCH, padding: "8px 14px", borderRadius: 8,
    border: "1px solid #94a3b8", background: "#f8fafc", cursor: "pointer", fontSize: 15,
  },
  primary: {
    minHeight: TOUCH, padding: "8px 14px", borderRadius: 8, border: "none",
    background: "#b45309", color: "#fff", cursor: "pointer", fontSize: 15, fontWeight: 700,
  },
  card: {
    border: "1px solid #e2e8f0", borderRadius: 12, padding: 12,
    marginBottom: 10, overflowWrap: "anywhere",
  },
  label: { display: "block", fontSize: 13, fontWeight: 600, margin: "10px 0 4px" },
  grid: {
    display: "grid", gap: 8,
    gridTemplateColumns: "repeat(auto-fit, minmax(min(220px, 100%), 1fr))",
  },
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || "Something went wrong. Try again.");
    error.notApplied = Boolean(body.notApplied);
    throw error;
  }
  return body;
}

function Field({ label, children }) {
  return (
    <div>
      <span style={styles.label}>{label}</span>
      {children}
    </div>
  );
}

const EMPTY_JOB = {
  name: "", clientName: "", siteName: "", otPreset: "turnaround_7x12",
  perDiemRule: "worked_day", perDiemDollars: "125", workweekStart: "2026-12-21",
};
const EMPTY_CRAFT = { code: "", name: "", rateDollars: "", burdenPct: "30" };
const EMPTY_WORKER = {
  fullName: "", payrollEmployeeId: "", badgeRef: "", craftId: "", perDiemEligible: true,
};

export default function TimekeeperScreen() {
  const [tab, setTab] = useState("sheet");
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [selectedJobId, setSelectedJobId] = useState("");
  const [jobForm, setJobForm] = useState(EMPTY_JOB);
  const [craftForm, setCraftForm] = useState(EMPTY_CRAFT);
  const [workerForm, setWorkerForm] = useState(EMPTY_WORKER);
  const [rosterCsv, setRosterCsv] = useState("");
  const [sheetForm, setSheetForm] = useState({
    workDate: "2026-12-21", crewName: "Crew A", foremanName: "",
    defaultHours: "12", defaultCostCode: "AREA-10",
  });
  const [bulk, setBulk] = useState({}); // workerId -> { hours, costCode }
  const [editingSheetId, setEditingSheetId] = useState(null);
  const [revisionReason, setRevisionReason] = useState({});
  const [exportForm, setExportForm] = useState({
    format: "adp_csv", periodStart: "2026-12-21", periodEnd: "2026-12-27",
  });

  const bundle = useStaleWhileRevalidate("timekeeper-bundle",
    () => api("/api/forge/timekeeper"));
  const data = bundle.data || {};
  const jobs = data.jobs || [];
  const job = jobs.find((row) => row.id === selectedJobId) || jobs[0] || null;
  const crafts = useMemo(
    () => (data.crafts || []).filter((row) => job && row.job_id === job.id),
    [data.crafts, job]);
  const workers = useMemo(
    () => (data.workers || []).filter((row) => job && row.job_id === job.id),
    [data.workers, job]);
  const timesheets = useMemo(
    () => (data.timesheets || [])
      .filter((row) => job && row.job_id === job.id)
      .sort((a, b) => a.work_date.localeCompare(b.work_date)),
    [data.timesheets, job]);
  const entries = data.entries || [];
  const revisions = data.revisions || [];
  const craftCode = (craftId) => crafts.find((row) => row.id === craftId)?.code || "";

  const errorText = typeof bundle.error === "string"
    ? bundle.error : bundle.error?.message || "";
  const notApplied = /has not been applied/.test(errorText);

  async function run(action, after) {
    setBusy(true);
    setNotice(null);
    try {
      const body = await action();
      setNotice({ ok: true, text: body.message || "Saved." });
      if (after) after(body);
      await bundle.refresh();
      return body;
    } catch (error) {
      setNotice({ ok: false, text: error.message });
      return null;
    } finally {
      setBusy(false);
    }
  }

  function bulkRow(worker) {
    return bulk[worker.id] || {
      hours: sheetForm.defaultHours, costCode: sheetForm.defaultCostCode,
    };
  }

  function saveSheet() {
    if (!job) return;
    const sheetEntries = workers
      .filter((worker) => worker.status === "active")
      .map((worker) => ({ worker, row: bulkRow(worker) }))
      .filter(({ row }) => Number(row.hours) > 0)
      .map(({ worker, row }) => ({
        workerId: worker.id, costCode: row.costCode, hours: Number(row.hours),
      }));
    if (editingSheetId) {
      run(() => api(`/api/forge/timekeeper/timesheets/${editingSheetId}`, {
        method: "PATCH", body: JSON.stringify({ entries: sheetEntries }),
      }), () => setEditingSheetId(null));
    } else {
      run(() => api("/api/forge/timekeeper/timesheets", {
        method: "POST",
        body: JSON.stringify({ jobId: job.id, ...sheetForm, entries: sheetEntries }),
      }));
    }
  }

  function editSheet(sheet) {
    const next = {};
    for (const entry of entries.filter((row) => row.timesheet_id === sheet.id)) {
      next[entry.worker_id] = { hours: String(Number(entry.hours)), costCode: entry.cost_code };
    }
    setBulk(next);
    setSheetForm((form) => ({
      ...form, workDate: sheet.work_date, crewName: sheet.crew_name,
      foremanName: sheet.foreman_name || "",
    }));
    setEditingSheetId(sheet.id);
    setTab("sheet");
  }

  function sheetTotals(sheet) {
    const sheetEntries = entries.filter((row) => row.timesheet_id === sheet.id);
    const sum = (key) => sheetEntries.reduce((total, row) => total + (row[key] || 0), 0) / 100;
    return {
      count: sheetEntries.length,
      st: sum("st_hundredths"), ot: sum("ot_hundredths"), dt: sum("dt_hundredths"),
    };
  }

  async function downloadExport() {
    const body = await run(() => api("/api/forge/timekeeper/export", {
      method: "POST", body: JSON.stringify({ jobId: job.id, ...exportForm }),
    }));
    if (!body?.csv) return;
    const blob = new Blob([body.csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = body.filename;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <main style={styles.wrap}>
      <h1 style={{ fontSize: 26, margin: "4px 0" }}>Timekeeper</h1>
      <p style={{ marginTop: 0, color: "#475569" }}>
        Turnaround crew sheets, per diem, and overtime math — exported to
        payroll. FORGE holds hours only: no SSNs, no bank data, no tax filing.
      </p>

      {notApplied && (
        <div style={{ ...styles.card, borderColor: "#f59e0b", background: "#fffbeb" }}>
          Timekeeper is built but its database change has not been applied yet.
          It goes live when Jason gives the word to apply the migration.
        </div>
      )}
      {errorText && !notApplied && (
        <div style={{ ...styles.card, borderColor: "#ef4444" }}>{errorText}</div>
      )}
      {notice && (
        <div
          role="status"
          style={{
            ...styles.card,
            borderColor: notice.ok ? "#22c55e" : "#ef4444",
            background: notice.ok ? "#f0fdf4" : "#fef2f2",
          }}
        >
          {notice.text}
        </div>
      )}

      <div style={styles.row}>
        <button
          type="button" style={styles.primary} disabled={busy || notApplied}
          onClick={() => run(
            () => api("/api/forge/timekeeper/demo-seed", {
              method: "POST", body: JSON.stringify({ workweekStart: "2026-12-21" }),
            }),
            (body) => setSelectedJobId(body.jobId),
          )}
        >
          Seed synthetic 40-man demo crew
        </button>
        {jobs.length > 0 && (
          <select
            aria-label="Job" style={{ ...styles.input, width: "auto", minWidth: 220 }}
            value={job?.id || ""} onChange={(event) => setSelectedJobId(event.target.value)}
          >
            {jobs.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}{row.is_demo ? " (synthetic)" : ""}
              </option>
            ))}
          </select>
        )}
      </div>

      <nav aria-label="Timekeeper sections" style={{ ...styles.row, margin: "14px 0" }}>
        {[["sheet", "Crew sheet"], ["roster", "Roster"], ["setup", "Job setup"], ["export", "Export"]].map(
          ([key, label]) => (
            <button
              key={key} type="button" disabled={busy}
              aria-pressed={tab === key}
              style={tab === key ? styles.primary : styles.button}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
      </nav>

      {tab === "setup" && (
        <section>
          <div style={styles.card}>
            <h2 style={{ marginTop: 0 }}>New job</h2>
            <div style={styles.grid}>
              <Field label="Job name">
                <input style={styles.input} value={jobForm.name}
                  onChange={(e) => setJobForm({ ...jobForm, name: e.target.value })} />
              </Field>
              <Field label="Client">
                <input style={styles.input} value={jobForm.clientName}
                  onChange={(e) => setJobForm({ ...jobForm, clientName: e.target.value })} />
              </Field>
              <Field label="Site">
                <input style={styles.input} value={jobForm.siteName}
                  onChange={(e) => setJobForm({ ...jobForm, siteName: e.target.value })} />
              </Field>
              <Field label="Overtime preset">
                <select style={styles.input} value={jobForm.otPreset}
                  onChange={(e) => setJobForm({ ...jobForm, otPreset: e.target.value })}>
                  {Object.entries(OT_PRESETS).map(([key, preset]) => (
                    <option key={key} value={key}>{preset.label}</option>
                  ))}
                </select>
              </Field>
              <Field label="Per diem rule">
                <select style={styles.input} value={jobForm.perDiemRule}
                  onChange={(e) => setJobForm({ ...jobForm, perDiemRule: e.target.value })}>
                  <option value="worked_day">Per worked day</option>
                  <option value="calendar_day">Per calendar day on site</option>
                </select>
              </Field>
              <Field label="Per diem $/day (tax treatment set in payroll)">
                <input style={styles.input} inputMode="decimal" value={jobForm.perDiemDollars}
                  onChange={(e) => setJobForm({ ...jobForm, perDiemDollars: e.target.value })} />
              </Field>
              <Field label="Workweek starts">
                <input style={styles.input} type="date" value={jobForm.workweekStart}
                  onChange={(e) => setJobForm({ ...jobForm, workweekStart: e.target.value })} />
              </Field>
            </div>
            <button
              type="button" style={{ ...styles.primary, marginTop: 12 }} disabled={busy}
              onClick={() => run(() => api("/api/forge/timekeeper/jobs", {
                method: "POST",
                body: JSON.stringify({
                  ...jobForm,
                  perDiemRateCents: Math.round(Number(jobForm.perDiemDollars || 0) * 100),
                }),
              }), (body) => { setSelectedJobId(body.jobId); setJobForm(EMPTY_JOB); })}
            >
              Save job
            </button>
          </div>

          {job && (
            <div style={styles.card}>
              <h2 style={{ marginTop: 0 }}>Crafts &amp; rates — {job.name}</h2>
              {crafts.map((craft) => (
                <div key={craft.id} style={{ ...styles.row, justifyContent: "space-between" }}>
                  <span>
                    <strong>{craft.code}</strong> {craft.name} — $
                    {(craft.rate_cents / 100).toFixed(2)}/hr + {Number(craft.burden_pct)}% burden
                  </span>
                  <button type="button" style={styles.button} disabled={busy}
                    onClick={() => run(() => api(
                      `/api/forge/timekeeper/crafts/${craft.id}`, { method: "DELETE" }))}>
                    Delete
                  </button>
                </div>
              ))}
              <div style={styles.grid}>
                <Field label="Code (PF, WELD…)">
                  <input style={styles.input} value={craftForm.code}
                    onChange={(e) => setCraftForm({ ...craftForm, code: e.target.value })} />
                </Field>
                <Field label="Craft name">
                  <input style={styles.input} value={craftForm.name}
                    onChange={(e) => setCraftForm({ ...craftForm, name: e.target.value })} />
                </Field>
                <Field label="Base rate $/hr">
                  <input style={styles.input} inputMode="decimal" value={craftForm.rateDollars}
                    onChange={(e) => setCraftForm({ ...craftForm, rateDollars: e.target.value })} />
                </Field>
                <Field label="Burden %">
                  <input style={styles.input} inputMode="decimal" value={craftForm.burdenPct}
                    onChange={(e) => setCraftForm({ ...craftForm, burdenPct: e.target.value })} />
                </Field>
              </div>
              <button
                type="button" style={{ ...styles.primary, marginTop: 12 }} disabled={busy}
                onClick={() => run(() => api("/api/forge/timekeeper/crafts", {
                  method: "POST",
                  body: JSON.stringify({
                    jobId: job.id, code: craftForm.code, name: craftForm.name,
                    rateCents: Math.round(Number(craftForm.rateDollars || 0) * 100),
                    burdenPct: Number(craftForm.burdenPct || 0),
                  }),
                }), () => setCraftForm(EMPTY_CRAFT))}
              >
                Save craft
              </button>
              <div style={{ marginTop: 16 }}>
                <button type="button" style={styles.button} disabled={busy}
                  onClick={() => run(() => api(
                    `/api/forge/timekeeper/jobs/${job.id}`, { method: "DELETE" }),
                  () => setSelectedJobId(""))}>
                  Delete this job (workers + crew sheets go with it)
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {tab === "roster" && job && (
        <section>
          <div style={styles.card}>
            <h2 style={{ marginTop: 0 }}>Roster — {workers.length} worker(s)</h2>
            {workers.map((worker) => (
              <div key={worker.id} style={{ ...styles.row, justifyContent: "space-between" }}>
                <span>
                  <strong>{worker.full_name}</strong> · {craftCode(worker.craft_id)} ·{" "}
                  {worker.payroll_employee_id}
                  {worker.per_diem_eligible ? " · per diem" : ""}
                  {worker.status === "demobed" ? " · demobed" : ""}
                </span>
                <span style={styles.row}>
                  <button type="button" style={styles.button} disabled={busy}
                    onClick={() => run(() => api(
                      `/api/forge/timekeeper/workers/${worker.id}`, {
                        method: "PATCH",
                        body: JSON.stringify({
                          status: worker.status === "demobed" ? "active" : "demobed",
                        }),
                      }))}>
                    {worker.status === "demobed" ? "Reactivate" : "Demob"}
                  </button>
                  <button type="button" style={styles.button} disabled={busy}
                    onClick={() => run(() => api(
                      `/api/forge/timekeeper/workers/${worker.id}`, { method: "DELETE" }))}>
                    Delete
                  </button>
                </span>
              </div>
            ))}
          </div>
          <div style={styles.card}>
            <h2 style={{ marginTop: 0 }}>Add worker</h2>
            <div style={styles.grid}>
              <Field label="Full name">
                <input style={styles.input} value={workerForm.fullName}
                  onChange={(e) => setWorkerForm({ ...workerForm, fullName: e.target.value })} />
              </Field>
              <Field label="Payroll employee ID (never an SSN)">
                <input style={styles.input} value={workerForm.payrollEmployeeId}
                  onChange={(e) => setWorkerForm(
                    { ...workerForm, payrollEmployeeId: e.target.value })} />
              </Field>
              <Field label="Badge ref">
                <input style={styles.input} value={workerForm.badgeRef}
                  onChange={(e) => setWorkerForm({ ...workerForm, badgeRef: e.target.value })} />
              </Field>
              <Field label="Craft">
                <select style={styles.input} value={workerForm.craftId}
                  onChange={(e) => setWorkerForm({ ...workerForm, craftId: e.target.value })}>
                  <option value="">Pick a craft</option>
                  {crafts.map((craft) => (
                    <option key={craft.id} value={craft.id}>{craft.code} {craft.name}</option>
                  ))}
                </select>
              </Field>
            </div>
            <label style={{ ...styles.row, minHeight: TOUCH, marginTop: 8 }}>
              <input type="checkbox" checked={workerForm.perDiemEligible}
                onChange={(e) => setWorkerForm(
                  { ...workerForm, perDiemEligible: e.target.checked })} />
              Per diem eligible
            </label>
            <button
              type="button" style={styles.primary} disabled={busy}
              onClick={() => run(() => api("/api/forge/timekeeper/workers", {
                method: "POST", body: JSON.stringify({ jobId: job.id, ...workerForm }),
              }), () => setWorkerForm(EMPTY_WORKER))}
            >
              Save worker
            </button>
          </div>
          <div style={styles.card}>
            <h2 style={{ marginTop: 0 }}>Import roster CSV</h2>
            <p style={{ color: "#475569" }}>
              Columns: full_name, payroll_employee_id, craft_code, badge_ref,
              per_diem_eligible. Duplicates and unknown crafts are refused
              before anything writes.
            </p>
            <textarea
              aria-label="Roster CSV" rows={6} style={{ ...styles.input, minHeight: 120 }}
              value={rosterCsv} onChange={(e) => setRosterCsv(e.target.value)}
              placeholder={"full_name,payroll_employee_id,craft_code,badge_ref,per_diem_eligible\nDemo Worker 41,DEMO-0041,PF,B-41,yes"}
            />
            <button
              type="button" style={{ ...styles.primary, marginTop: 12 }} disabled={busy}
              onClick={() => run(() => api("/api/forge/timekeeper/workers", {
                method: "POST", body: JSON.stringify({ jobId: job.id, rosterCsv }),
              }), () => setRosterCsv(""))}
            >
              Import roster
            </button>
          </div>
        </section>
      )}

      {tab === "sheet" && job && (
        <section>
          <div style={styles.card}>
            <h2 style={{ marginTop: 0 }}>
              {editingSheetId ? "Edit draft crew sheet" : "Daily crew sheet"} — {job.name}
            </h2>
            <div style={styles.grid}>
              <Field label="Work date">
                <input style={styles.input} type="date" value={sheetForm.workDate}
                  onChange={(e) => setSheetForm({ ...sheetForm, workDate: e.target.value })} />
              </Field>
              <Field label="Crew">
                <input style={styles.input} value={sheetForm.crewName}
                  onChange={(e) => setSheetForm({ ...sheetForm, crewName: e.target.value })} />
              </Field>
              <Field label="Foreman">
                <input style={styles.input} value={sheetForm.foremanName}
                  onChange={(e) => setSheetForm({ ...sheetForm, foremanName: e.target.value })} />
              </Field>
              <Field label="Default hours">
                <input style={styles.input} inputMode="decimal" value={sheetForm.defaultHours}
                  onChange={(e) => setSheetForm({ ...sheetForm, defaultHours: e.target.value })} />
              </Field>
              <Field label="Default cost code">
                <input style={styles.input} value={sheetForm.defaultCostCode}
                  onChange={(e) => setSheetForm(
                    { ...sheetForm, defaultCostCode: e.target.value })} />
              </Field>
            </div>
            <p style={{ color: "#475569" }}>
              Bulk entry: every active worker starts at the defaults. Set
              hours to 0 for anyone off. Split cost codes allocate
              straight time first, in entry order.
            </p>
            {workers.filter((worker) => worker.status === "active").map((worker) => {
              const row = bulkRow(worker);
              return (
                <div key={worker.id} style={{
                  display: "grid", gap: 8, alignItems: "center", marginBottom: 8,
                  gridTemplateColumns: "minmax(0, 1fr) 96px minmax(0, 140px)",
                }}>
                  <span>
                    <strong>{worker.full_name}</strong><br />
                    <small>{craftCode(worker.craft_id)} · {worker.payroll_employee_id}</small>
                  </span>
                  <input
                    aria-label={`Hours for ${worker.full_name}`} style={styles.input}
                    inputMode="decimal" value={row.hours}
                    onChange={(e) => setBulk({
                      ...bulk, [worker.id]: { ...row, hours: e.target.value },
                    })} />
                  <input
                    aria-label={`Cost code for ${worker.full_name}`} style={styles.input}
                    value={row.costCode}
                    onChange={(e) => setBulk({
                      ...bulk, [worker.id]: { ...row, costCode: e.target.value },
                    })} />
                </div>
              );
            })}
            <div style={styles.row}>
              <button type="button" style={styles.primary} disabled={busy} onClick={saveSheet}>
                {editingSheetId ? "Save entries" : "Save crew sheet"}
              </button>
              {editingSheetId && (
                <button type="button" style={styles.button} disabled={busy}
                  onClick={() => { setEditingSheetId(null); setBulk({}); }}>
                  Cancel edit
                </button>
              )}
            </div>
          </div>

          {timesheets.map((sheet) => {
            const totals = sheetTotals(sheet);
            const sheetRevisions = revisions.filter(
              (row) => row.timesheet_id === sheet.id);
            return (
              <div key={sheet.id} style={styles.card}>
                <div style={{ ...styles.row, justifyContent: "space-between" }}>
                  <span>
                    <strong>{sheet.work_date} · {sheet.crew_name}</strong> — {sheet.status}
                    {sheet.foreman_name ? ` · foreman ${sheet.foreman_name}` : ""}
                    <br />
                    <small>
                      {totals.count} entries · ST {totals.st.toFixed(2)} · OT{" "}
                      {totals.ot.toFixed(2)} · DT {totals.dt.toFixed(2)}
                    </small>
                  </span>
                  <span style={styles.row}>
                    {sheet.status === "draft" && (
                      <>
                        <button type="button" style={styles.button} disabled={busy}
                          onClick={() => editSheet(sheet)}>Edit</button>
                        <button type="button" style={styles.primary} disabled={busy}
                          onClick={() => run(() => api(
                            `/api/forge/timekeeper/timesheets/${sheet.id}`, {
                              method: "PATCH",
                              body: JSON.stringify({
                                status: "approved",
                                actorName: sheet.foreman_name || "Foreman",
                              }),
                            }))}>
                          Foreman approve
                        </button>
                        <button type="button" style={styles.button} disabled={busy}
                          onClick={() => run(() => api(
                            `/api/forge/timekeeper/timesheets/${sheet.id}`,
                            { method: "DELETE" }))}>
                          Delete
                        </button>
                      </>
                    )}
                    {sheet.status === "approved" && (
                      <>
                        <button type="button" style={styles.button} disabled={busy}
                          onClick={() => run(() => api(
                            `/api/forge/timekeeper/timesheets/${sheet.id}`, {
                              method: "PATCH", body: JSON.stringify({ status: "draft" }),
                            }))}>
                          Back to draft
                        </button>
                        <button type="button" style={styles.primary} disabled={busy}
                          onClick={() => run(() => api(
                            `/api/forge/timekeeper/timesheets/${sheet.id}`, {
                              method: "PATCH",
                              body: JSON.stringify({
                                status: "locked", actorName: "Timekeeper",
                              }),
                            }))}>
                          Lock day
                        </button>
                      </>
                    )}
                  </span>
                </div>
                {sheet.status === "locked" && (
                  <div style={{ marginTop: 10 }}>
                    {sheetRevisions.map((revision) => (
                      <div key={revision.id} style={{ color: "#475569" }}>
                        Revision: {revision.reason}
                        {revision.created_by ? ` — ${revision.created_by}` : ""}
                      </div>
                    ))}
                    <div style={styles.row}>
                      <input
                        aria-label={`Revision reason for ${sheet.work_date}`}
                        style={{ ...styles.input, flex: "1 1 220px", width: "auto" }}
                        placeholder="Why is this locked day being corrected?"
                        value={revisionReason[sheet.id] || ""}
                        onChange={(e) => setRevisionReason(
                          { ...revisionReason, [sheet.id]: e.target.value })} />
                      <button type="button" style={styles.button} disabled={busy}
                        onClick={() => run(() => api(
                          `/api/forge/timekeeper/timesheets/${sheet.id}/revisions`, {
                            method: "POST",
                            body: JSON.stringify({
                              reason: revisionReason[sheet.id] || "",
                              actorName: "Timekeeper",
                            }),
                          }), () => setRevisionReason({ ...revisionReason, [sheet.id]: "" }))}>
                        Record revision
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}

      {tab === "export" && job && (
        <section>
          <div style={styles.card}>
            <h2 style={{ marginTop: 0 }}>Payroll export — {job.name}</h2>
            <p style={{ color: "#475569" }}>
              Only approved or locked crew sheets export. ADP CSV carries
              REG/OT/DT earning codes plus PD per-diem days; earning-code
              tax treatment is set in ADP, not FORGE. Client hours CSV is
              burdened labor by cost code for T&amp;M billing.
            </p>
            <div style={styles.grid}>
              <Field label="Format">
                <select style={styles.input} value={exportForm.format}
                  onChange={(e) => setExportForm({ ...exportForm, format: e.target.value })}>
                  <option value="adp_csv">ADP payroll CSV</option>
                  <option value="client_hours_csv">Client hours (burdened)</option>
                </select>
              </Field>
              <Field label="Period start">
                <input style={styles.input} type="date" value={exportForm.periodStart}
                  onChange={(e) => setExportForm(
                    { ...exportForm, periodStart: e.target.value })} />
              </Field>
              <Field label="Period end">
                <input style={styles.input} type="date" value={exportForm.periodEnd}
                  onChange={(e) => setExportForm(
                    { ...exportForm, periodEnd: e.target.value })} />
              </Field>
            </div>
            <div style={{ ...styles.row, marginTop: 12 }}>
              <button type="button" style={styles.primary} disabled={busy}
                onClick={downloadExport}>
                Download CSV
              </button>
              <button type="button" style={styles.button} disabled={busy}
                onClick={() => setExportForm({
                  ...exportForm,
                  periodEnd: addDays(exportForm.periodStart, 6),
                })}>
                Set end = start + 6 days
              </button>
            </div>
            {(data.exports || []).filter((row) => row.job_id === job.id).map((row) => (
              <div key={row.id} style={{ color: "#475569", marginTop: 8 }}>
                {row.format} · {row.period_start} to {row.period_end} ·{" "}
                {row.row_count} rows ·{" "}
                {row.status === "pending"
                  ? `pending verification (not a completed export) · snapshot sha256 ${String(row.snapshot_sha256 || "").slice(0, 12)}…`
                  : row.status === "legacy"
                    ? `legacy export · sha256 ${String(row.file_sha256 || "").slice(0, 12)}…`
                    : `finalized · file sha256 ${String(row.file_sha256 || "").slice(0, 12)}…`}
              </div>
            ))}
          </div>
        </section>
      )}

      {!job && !notApplied && (
        <div style={styles.card}>
          No job yet. Seed the synthetic demo crew above, or create a job
          under Job setup.
        </div>
      )}
    </main>
  );
}
