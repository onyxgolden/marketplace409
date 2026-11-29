"use client";
import { useRef, useState } from "react";
import { goldControlClassName } from "@/components/forge/forgeMetallicTheme";

// no-blank-screens verdict: N/A — no mount-time fetch. Previews and approvals
// are deliberately user-gated behind explicit buttons (the approval endpoint
// recomputes its batch fresh from Rentec immediately before writing, and the
// panel's own comments note auto-fetching would hit Rentec's rate limit), so
// nothing here can move to stale-while-revalidate. First paint is static copy
// + "Run preview" with inline error/confirm states: never blank.
const money = (cents) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number(cents || 0) / 100);

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Formats a YYYY-MM-DD cutoff as "Aug 23, 2026" without a Date parse, so no timezone
// can shift the day. Falls back to the raw string for anything unexpected.
function formatCutoffDate(date) {
  const parts = String(date || "").split("-");
  if (parts.length !== 3) return String(date || "—");
  const monthName = MONTH_NAMES[Number(parts[1]) - 1];
  return monthName ? `${monthName} ${Number(parts[2])}, ${parts[0]}` : String(date);
}

// Groups an approval's rejected rows by their server reason (count + reason only — never a
// raw sourceRecordId, transaction id, or category detail), so the operator sees WHY rows
// were not imported without any per-row private content.
function groupRejections(rejected = []) {
  const grouped = new Map();
  for (const entry of rejected) {
    const reason = typeof entry?.reason === "string" && entry.reason ? entry.reason : "Rejected.";
    grouped.set(reason, (grouped.get(reason) || 0) + 1);
  }
  return [...grouped.entries()].map(([reason, count]) => ({ reason, count }));
}

// Sums the per-year skipped-by-cutoff totals into one line. The totals are raw source-sign
// totals (split by the sign of the source amount), not verified income/expense — the UI
// labels them that way wherever it shows them.
function sumSkippedTotals(totalsByYear = {}) {
  let count = 0, incomeCents = 0, expensesCents = 0;
  for (const totals of Object.values(totalsByYear)) {
    count += Number(totals?.count || 0);
    incomeCents += Number(totals?.incomeCents || 0);
    expensesCents += Number(totals?.expensesCents || 0);
  }
  return { count, incomeCents, expensesCents };
}

// Narrow, authenticated import-control screen for the Rentec financial-history resume importer.
// Deliberately shows only aggregate counts and dollar totals per year — never a raw transaction
// description, Rentec category, or transaction id — and only ever lets one year be approved at a
// time, oldest first, with an explicit confirm step before anything is written.
//
// Date cutoff (delta import): the preview resolves an effective cutoff — the newest Rentec
// transaction already stored for this owner, unless the operator enters an earlier date — and
// the panel keeps that chosen cutoff for the whole import SESSION (sessionCutoffDate). A blank
// input on a fresh preview reuses the session cutoff, never a freshly recomputed default, so a
// partial approval can never strand same-date siblings by advancing the default. The server
// default is looked up only when the session starts or when the operator intentionally resets
// it ("Use latest suggested cutoff"). Editing the cutoff, a failed preview refresh, or any
// context change invalidates the pinned preview: the operator must re-preview before approving
// again. Preview, approval, and date edits are serialized: a refresh clears the open
// confirmation and disables approval immediately, the date input is disabled during operations,
// and a generation guard discards any stale preview response or approval result that lands
// after a newer operation superseded it. The cutoff is a filter, not proof of coverage — the
// preview's notes say so, and an earlier explicit date recovers rows a partial import missed.
export default function RentecFinancialHistoryImportPanel() {
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [error, setError] = useState("");
  const [batchPlan, setBatchPlan] = useState(null);
  const [classificationCounts, setClassificationCounts] = useState(null);
  const [importBatchId, setImportBatchId] = useState(null);
  const [confirmingYear, setConfirmingYear] = useState(null);
  const [approvingYear, setApprovingYear] = useState(null);
  // Populated only when confirmApprove() succeeds for that year — this session's own record of what
  // it approved, ACCUMULATED across attempts for the same year (inserted/skipped/dollar totals
  // sum — the RPC counts only newly inserted rows per call, so summing never double-counts — and
  // rejections accumulate by sourceRecordId, dropping rows a later attempt resolved). Kept
  // displayed with its result even after a fresh preview no longer lists that year (because it
  // now has nothing left eligible). Completed approvals are facts, not preview state, and stay
  // through invalidations.
  const [approvedYearResults, setApprovedYearResults] = useState({}); // { [year]: { insertedCount, skippedCount, rejectedCount, rejected: [{ sourceRecordId, reason }], incomeCents, expenseCents } }
  // The cutoff the operator typed ("" = use the session cutoff, or the server-suggested default
  // when no session cutoff exists yet) and the effective cutoff the last successful preview
  // resolved and pinned. Approvals send the pinned value.
  const [cutoffInput, setCutoffInput] = useState("");
  const [pinnedCutoffDate, setPinnedCutoffDate] = useState(null);
  // The cutoff chosen for this import SESSION — set from the first successful preview (the
  // operator's explicit date, or the server-suggested default) and kept for the whole session,
  // across refreshes, partial approvals, and failed refreshes. It is NOT preview state: a
  // failed or invalidated preview never moves it. Only an explicitly typed date (on the next
  // successful preview) or the intentional "Use latest suggested cutoff" reset changes it.
  // The server default is therefore looked up only when the session starts or on reset.
  const [sessionCutoffDate, setSessionCutoffDate] = useState(null);
  // Generation counter: bumped on every preview start, approval start, and invalidation. An
  // async response/result only touches state when its generation is still current — a stale
  // preview response (e.g. one that lands after the operator edited the date) or a stale
  // approval result (one that lands after a refresh started) is discarded, never installed
  // over the newer operation's state.
  const generationRef = useRef(0);
  // Generation of the preview currently in flight (null when none): only that generation's
  // completion clears the loading flag, so an older response can never switch the button back
  // to idle while a newer preview is still running.
  const loadingPreviewGenerationRef = useRef(null);
  const [skippedTotalsByYear, setSkippedTotalsByYear] = useState(null);
  const [previewNotes, setPreviewNotes] = useState([]);

  // Clears everything that belongs to the current preview — the plan, the counts, the pinned
  // cutoff, and any open confirmation. Used when the cutoff is edited, when a preview refresh
  // fails, or whenever the preview's context changes: nothing may be approved against a stale
  // preview. Completed approvals (approvedYearResults) are facts, not preview state, and stay.
  // Bumping the generation discards any in-flight preview/approval result: it may no longer
  // install a plan or mutate the (now cleared) preview state. The session cutoff is NOT
  // cleared here — it is session state, not preview state.
  function invalidatePreview() {
    generationRef.current += 1;
    setBatchPlan(null); setClassificationCounts(null); setPinnedCutoffDate(null);
    setSkippedTotalsByYear(null); setPreviewNotes([]); setConfirmingYear(null);
  }

  // Intentional reset only: clears the retained session cutoff (and the typed input) so the
  // NEXT preview looks the server-suggested default up again. Never automatic — a partial
  // approval, a failed refresh, or an invalidated preview never resets it.
  function resetSessionCutoff() {
    setSessionCutoffDate(null);
    setCutoffInput("");
    invalidatePreview();
  }

  function onCutoffInputChange(value) {
    setCutoffInput(value);
    invalidatePreview();
  }

  async function runPreview() {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    loadingPreviewGenerationRef.current = generation;
    setLoadingPreview(true); setError("");
    // The confirmation belongs to the preview being replaced: clear it immediately, before
    // the fetch, so no Confirm click can overlap the refresh.
    setConfirmingYear(null);
    try {
      // The session cutoff wins over a fresh server default: a blank input reuses the cutoff
      // this session already chose (explicitly typed, or the default from the first preview).
      // Only a session start (no session cutoff yet) or an explicit reset sends no cutoff
      // and lets the server suggest a fresh default.
      const effectiveCutoff = cutoffInput ? cutoffInput : sessionCutoffDate;
      const response = await fetch("/api/rental/rentec-financial-history-import-preview", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(effectiveCutoff ? { cutoffDate: effectiveCutoff } : {}),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      // Stale response: a newer operation (edit, reset, or another preview) superseded this
      // one — discard it entirely instead of installing its plan and pin over newer state.
      if (generationRef.current !== generation) return;
      const resolvedCutoff = body.cutoffDate || body.preview?.cutoffDate || null;
      setBatchPlan(body.batchPlan);
      setClassificationCounts(body.preview.classificationCounts);
      setPinnedCutoffDate(resolvedCutoff);
      setSkippedTotalsByYear(body.preview.skippedByCutoffTotalsByYear || null);
      setPreviewNotes(Array.isArray(body.preview.notes) ? body.preview.notes : []);
      // Retain the chosen cutoff for the session: an explicitly typed date becomes the
      // session cutoff; a default preview pins the session on first use and never moves it.
      if (cutoffInput) setSessionCutoffDate(resolvedCutoff);
      else setSessionCutoffDate((current) => current ?? resolvedCutoff);
      setConfirmingYear(null);
      if (!importBatchId) setImportBatchId(`rentec_financial_history_ui_${crypto.randomUUID()}`);
    } catch (caught) {
      // A failed refresh invalidates the stale preview — never approve against a preview
      // the server just refused to reproduce. Only when this generation is still current:
      // a newer operation already owns the UI and must not be cleared by this stale failure.
      // The session cutoff is kept either way, so the retry reuses the exact same cutoff.
      if (generationRef.current !== generation) return;
      invalidatePreview();
      setError(caught.message);
    }
    finally {
      if (loadingPreviewGenerationRef.current === generation) {
        loadingPreviewGenerationRef.current = null;
        setLoadingPreview(false);
      }
    }
  }

  const pendingByYear = batchPlan?.eligibleByYear || [];
  // Rows to render: every year still pending in the last-loaded preview, plus every year this
  // session already approved (so its result stays visible as "Done" even before the next manual
  // preview refresh) — merged and sorted ascending, oldest first.
  const years = [...new Set([...pendingByYear.map((batch) => batch.year), ...Object.keys(approvedYearResults)])].sort();
  // The oldest year with a pending batch in the current preview. An approved year's batch is
  // removed from the local plan on success (below), so a year only reappears here when a fresh
  // preview finds still-eligible rows for it — including the same year, which is exactly the
  // retry path for rows a partial approval left behind.
  const nextYear = pendingByYear[0]?.year ?? null;

  function startConfirm(year) { setConfirmingYear(year); setError(""); }
  function cancelConfirm() { setConfirmingYear(null); }

  async function confirmApprove(batch) {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    setApprovingYear(batch.year); setConfirmingYear(null); setError("");
    try {
      const response = await fetch("/api/rental/rentec-financial-history-import-approve", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ importBatchId, sourceRecordIds: batch.sourceRecordIds, cutoffDate: pinnedCutoffDate }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      // Guard the handler, not just the UI: if a refresh, edit, or reset superseded this
      // approval while it was in flight, its result must not mutate the new plan — the newer
      // preview is the source of truth, and a fresh preview shows the approval's effect.
      if (generationRef.current !== generation) return;
      // Session aggregate, not the latest attempt: inserted/skipped/dollar totals accumulate
      // across retries (the RPC counts only newly inserted rows per call, so summing never
      // double-counts), and rejections accumulate by sourceRecordId — except a row this
      // attempt resolved (requested and not rejected) drops out of the rejected list, since
      // it is now imported whether this call or a concurrent one inserted it.
      setApprovedYearResults((current) => {
        const prior = current[batch.year];
        const rejectedIds = new Set((body.rejected || []).map((entry) => entry.sourceRecordId));
        const stillRejected = (prior?.rejected || []).filter((entry) => !batch.sourceRecordIds.includes(entry.sourceRecordId) || rejectedIds.has(entry.sourceRecordId));
        const bySourceRecordId = new Map();
        for (const entry of [...stillRejected, ...(body.rejected || [])]) bySourceRecordId.set(entry.sourceRecordId, entry);
        const rejected = [...bySourceRecordId.values()];
        return {
          ...current,
          [batch.year]: {
            insertedCount: (prior?.insertedCount || 0) + body.insertedCount,
            skippedCount: (prior?.skippedCount || 0) + body.skippedCount,
            rejected,
            rejectedCount: rejected.length,
            incomeCents: (prior?.incomeCents || 0) + body.incomeCents,
            expenseCents: (prior?.expenseCents || 0) + body.expenseCents,
          },
        };
      });
      // The approval response is authoritative for what was requested: the year's requested
      // rows are resolved (inserted, concurrently-inserted, or rejected), so the batch leaves
      // the local plan. A fresh preview re-derives what's still eligible — including leftover
      // rows for this same year — and only that fresh preview can make the year approvable
      // again. Keeping the stale batch would show "Ready" for rows that no longer exist.
      setBatchPlan((current) => current ? { ...current, eligibleByYear: current.eligibleByYear.filter((candidate) => candidate.year !== batch.year) } : current);
    } catch (caught) {
      // A stale failure must not overwrite the newer operation's error state (or clear a
      // newer plan's error); only the current generation reports its own failure.
      if (generationRef.current === generation) setError(caught.message);
    }
    finally { setApprovingYear(null); }
  }

  const skippedTotals = sumSkippedTotals(skippedTotalsByYear || {});

  return <section className="space-y-6" data-rentec-financial-history-import>
    <div className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-700 dark:bg-slate-900">
      <p className="text-xs font-black uppercase tracking-[0.2em] text-sky-700 dark:text-sky-400">Financial History</p>
      <h2 className="mt-1 text-3xl font-black tracking-tight text-slate-950 dark:text-white">Import Rentec financial history</h2>
      <p className="mt-2 max-w-3xl text-sm text-slate-600 dark:text-slate-400">
        Preview the Rentec transaction history still missing from Rental Manager&apos;s financial events and,
        on your explicit approval, import it one year at a time, oldest first. Nothing is written until
        you confirm a specific year, and every batch is recomputed fresh on the server immediately before
        it writes anything.
      </p>
      <p className="mt-3 text-sm font-bold text-amber-800 dark:text-amber-400">Preview only until you approve a specific year below — nothing is written by loading this page or running a preview.</p>

      <div className="mt-5">
        <label htmlFor="rentec-cutoff-date" className="block text-sm font-black text-slate-700 dark:text-slate-300">Import transactions after (optional)</label>
        <input id="rentec-cutoff-date" type="date" value={cutoffInput} disabled={loadingPreview || approvingYear !== null} onChange={(event) => onCutoffInputChange(event.target.value)}
          className="mt-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-bold text-slate-900 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-white" />
        {sessionCutoffDate ? <p className="mt-2 text-sm font-bold text-slate-700 dark:text-slate-300">
          Session cutoff: {formatCutoffDate(sessionCutoffDate)} — kept for this import session, so a fresh preview reuses it instead of taking the newest stored date.{" "}
          <button type="button" disabled={loadingPreview || approvingYear !== null} onClick={resetSessionCutoff} className="font-black text-sky-700 underline disabled:opacity-50 dark:text-sky-400">Use latest suggested cutoff</button>
        </p> : null}
        <p className="mt-1 max-w-3xl text-xs text-slate-500 dark:text-slate-400">
          {sessionCutoffDate
            ? "Blank reuses this session's cutoff (shown above) — a fresh preview does not take the newest stored date. "
            : "Leave blank to use the suggested cutoff — the newest Rentec transaction already in FORGE. "}
          An earlier date recovers rows a partial import missed; rows already stored are still never re-imported. If this is the first import, enter a date — without prior history the preview needs one. Changing the date clears the current preview; run it again before approving.
        </p>
      </div>

      <div className="mt-5">
        <button type="button" disabled={loadingPreview || approvingYear !== null} onClick={runPreview}
          className={`rounded-xl px-5 py-3 text-sm font-black transition disabled:opacity-50 ${goldControlClassName}`}>
          {loadingPreview ? "Running preview…" : batchPlan ? "Run fresh preview" : "Run preview"}
        </button>
      </div>

      {error ? <p role="alert" className="mt-4 rounded-xl bg-red-50 p-4 text-sm font-bold text-red-800 dark:bg-red-950/40 dark:text-red-300">{error}</p> : null}

      {pinnedCutoffDate ? <p className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-950/40 dark:text-slate-300">
        Cutoff: {formatCutoffDate(pinnedCutoffDate)} — transactions on or before this date are excluded by the selected cutoff. The cutoff is a filter, not proof those rows were already imported.
      </p> : null}

      {skippedTotals.count > 0 ? <p className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-950/40 dark:text-slate-300">
        {skippedTotals.count} row{skippedTotals.count === 1 ? "" : "s"} ({money(skippedTotals.incomeCents)} income / {money(skippedTotals.expensesCents)} expense) excluded by the selected cutoff — source-signed totals, not verified income/expense. Not included in any batch below.
      </p> : null}

      {previewNotes.length > 0 ? <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-slate-500 dark:text-slate-400">
        {previewNotes.map((note, index) => <li key={index}>{note}</li>)}
      </ul> : null}

      {classificationCounts ? <div className="mt-6 grid gap-3 sm:grid-cols-3 xl:grid-cols-5">
        {Object.entries(classificationCounts).map(([classification, count]) => (
          <div key={classification} className="rounded-xl bg-slate-100 p-4 dark:bg-slate-800">
            <p className="text-xs font-black uppercase text-slate-500 dark:text-slate-400">{classification.replace(/([a-z])([A-Z])/g, "$1 $2")}</p>
            <p className="mt-1 text-xl font-black text-slate-950 dark:text-white">{count}</p>
          </div>
        ))}
      </div> : null}

      {batchPlan?.heldBackCommissions?.count > 0 ? (
        <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm font-bold text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          {batchPlan.heldBackCommissions.count} row{batchPlan.heldBackCommissions.count === 1 ? "" : "s"} ({money(batchPlan.heldBackCommissions.amountCents)}) held back for manual review —
          possible real-estate-purchase duplicates that this importer can&apos;t safely auto-classify. Not included in any batch below.
        </p>
      ) : null}

      {batchPlan?.excludedZeroAmountCount > 0 ? (
        <p className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-950/40 dark:text-slate-300">
          {batchPlan.excludedZeroAmountCount} row{batchPlan.excludedZeroAmountCount === 1 ? "" : "s"} with a $0.00 amount excluded automatically —
          no financial impact to record. Not included in any batch below.
        </p>
      ) : null}

      {batchPlan ? <div className="mt-6 overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700">
        <table className="w-full text-left text-sm">
          <thead><tr className="border-b border-slate-200 dark:border-slate-700"><th className="p-2 text-slate-700 dark:text-slate-300">Year</th><th className="p-2 text-slate-700 dark:text-slate-300">Rows</th><th className="p-2 text-slate-700 dark:text-slate-300">Income</th><th className="p-2 text-slate-700 dark:text-slate-300">Expense</th><th className="p-2 text-slate-700 dark:text-slate-300">Status</th><th className="p-2"></th></tr></thead>
          <tbody>
            {years.length === 0 ? <tr><td colSpan={6} className="p-3 text-slate-500 dark:text-slate-400">Nothing eligible to import — every available year is already represented, held back for review, or excluded.</td></tr> : null}
            {years.map((year) => {
              const batch = pendingByYear.find((candidate) => candidate.year === year);
              const result = approvedYearResults[year];
              // Done only when this session's approval for the year was complete (nothing
              // rejected) AND no fresh preview lists the year as pending again. A year with
              // rejections, or with newly eligible rows after a fresh preview, is never Done.
              const isDone = Boolean(result) && result.rejectedCount === 0 && !batch;
              const isNext = year === nextYear;
              const isConfirming = confirmingYear === year;
              const isApproving = approvingYear === year;
              const rejectionGroups = result ? groupRejections(result.rejected) : [];
              return <tr key={year} className="border-b border-slate-100 align-top last:border-b-0 dark:border-slate-800">
                <td className="p-2 font-black text-slate-950 dark:text-white">{year}</td>
                <td className="p-2 text-slate-700 dark:text-slate-300">{batch ? batch.count : result ? result.insertedCount : 0}</td>
                <td className="p-2 tabular-nums text-slate-700 dark:text-slate-300">{money(batch ? batch.incomeCents : result ? result.incomeCents : 0)}</td>
                <td className="p-2 tabular-nums text-slate-700 dark:text-slate-300">{money(batch ? batch.expenseCents : result ? result.expenseCents : 0)}</td>
                <td className="p-2">
                  {isDone ? <span className="font-bold text-emerald-700 dark:text-emerald-400">Done — {result.insertedCount} imported</span>
                    : batch ? (<span>
                      {isApproving ? <span className="font-bold text-slate-500 dark:text-slate-400">Approving…</span>
                        : isNext ? <span className="font-bold text-sky-700 dark:text-sky-400">Ready</span>
                        : <span className="text-slate-400 dark:text-slate-500">Waiting for earlier years</span>}
                      {result ? <span className="mt-1 block text-xs font-bold text-slate-500 dark:text-slate-400">Previously imported {result.insertedCount}</span> : null}
                    </span>)
                    : result ? <span className="font-bold text-amber-700 dark:text-amber-400">Imported {result.insertedCount} — {result.rejectedCount} not imported</span>
                    : <span className="text-slate-400 dark:text-slate-500">Waiting for earlier years</span>}
                  {rejectionGroups.length > 0 ? <span className="mt-1 block text-xs text-slate-500 dark:text-slate-400">
                    {rejectionGroups.map(({ reason, count }) => <span key={reason} className="block">{count} row{count === 1 ? "" : "s"}: {reason}</span>)}
                  </span> : null}
                  {result && result.skippedCount > 0 ? <span className="mt-1 block text-xs font-bold text-slate-500 dark:text-slate-400">
                    Dollar totals are amounts requested — {result.skippedCount} row{result.skippedCount === 1 ? "" : "s"} {result.skippedCount === 1 ? "was" : "were"} already inserted by another import.
                  </span> : null}
                </td>
                <td className="p-2">
                  {isDone || !batch ? null : isConfirming ? (
                    <div className="rounded-xl border-2 border-red-700 bg-red-50 p-3 dark:border-red-500 dark:bg-red-950/30">
                      <p className="font-black text-red-900 dark:text-red-200">Confirm: import {batch.count} row{batch.count === 1 ? "" : "s"} for {year} ({money(batch.incomeCents)} income / {money(batch.expenseCents)} expense)?</p>
                      <p className="mt-1 text-xs text-red-800 dark:text-red-300">Cutoff: {formatCutoffDate(pinnedCutoffDate)} — transactions on or before this date are excluded by the selected cutoff. The server recomputes this batch fresh from Rentec immediately before writing — a row that&apos;s no longer safe is rejected, not imported.</p>
                      <div className="mt-2 flex gap-2">
                        <button type="button" disabled={isApproving || loadingPreview} onClick={() => confirmApprove(batch)} className="rounded-lg bg-red-700 px-4 py-2 text-xs font-black text-white transition hover:bg-red-800 disabled:opacity-50">Confirm approval</button>
                        <button type="button" disabled={isApproving} onClick={cancelConfirm} className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-black text-slate-700 transition hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-800">Cancel</button>
                      </div>
                    </div>
                  ) : (
                    <button type="button" disabled={!isNext || approvingYear !== null || !pinnedCutoffDate || loadingPreview} onClick={() => startConfirm(year)}
                      className={`rounded-lg px-4 py-2 text-xs font-black transition disabled:opacity-50 ${goldControlClassName}`}>
                      Approve {year}
                    </button>
                  )}
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div> : null}
    </div>
  </section>;
}
