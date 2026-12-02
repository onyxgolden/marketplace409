"use client";
import { useRef, useState } from "react";
import { goldControlClassName } from "@/components/forge/forgeMetallicTheme";
import { isCommissionsCategory, isZeroOrNegativeAmount } from "@/domains/rentec-financial-history-import/rentecFinancialHistoryImportBatchPlan";
import { invalidateRentalDashboardPayload } from "./useRentalDashboardPayload";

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
  // Populated only when confirmApprove() records a result for that year — this session's
  // own record of what it approved, ACCUMULATED across attempts. One row, one bucket:
  // - insertedCount: rows this session's RPC calls confirmed inserted. The RPC counts only
  //   newly inserted rows per call, so summing insertedCount never double-counts INSERTS.
  // - skippedCount: rows the RPC skipped as already present (a concurrent import). An
  //   ATTEMPT count, not a unique-row count — a row retried between attempts can repeat
  //   in it, and the UI labels it that way.
  // - alreadyRepresentedSourceRecordIds: rows a response reported as alreadyRepresented
  //   that this session did NOT already count as inserted — resolved with no write
  //   needed. Stored as IDs (not just a count) so a later attempt can't count the same
  //   row twice. Normalized against the completed union on EVERY response: a row that
  //   completes in a later attempt leaves this list (fix round 5, P1).
  // - completedSourceRecordIds: rows the completed chunks of an approval were asked to
  //   write — inserted AND RPC-skipped together. The RPC's aggregate counts cannot say
  //   WHICH row it inserted vs skipped, so this set is the session's RESOLVED set, not
  //   a per-ID inserted claim: a later retry reports these rows as alreadyRepresented,
  //   and this set keeps them from being double-counted into the represented bucket.
  //   (Fix round 4, P1.1: the route returns this set on success too, so the set stays
  //   complete across attempts.)
  // - uncertainSourceRecordIds + uncertainCount: rows whose outcome is unknown after a
  //   partial RPC failure. uncertainCount is authoritative (it can exceed the ID list
  //   only if a server ever omits the IDs — defensive); the IDs are what a fresh
  //   preview or a retry reconciles. Never "not imported" — unknown is unknown.
  // - rejected: genuinely unresolved rows only (structured outcome "rejected");
  //   alreadyRepresented rows never land here.
  // - incomeCents/expenseCents: CUMULATIVE amounts requested across attempts — a row
  //   retried between attempts has its dollars counted twice, so these are NOT unique
  //   financial amounts, and the UI labels them that way.
  // Kept displayed with its result even after a fresh preview no longer lists that year (because it
  // now has nothing left eligible). Completed approvals are facts, not preview state, and stay
  // through invalidations.
  const [approvedYearResults, setApprovedYearResults] = useState({}); // { [year]: { insertedCount, skippedCount, alreadyRepresentedSourceRecordIds, completedSourceRecordIds, uncertainSourceRecordIds, uncertainCount, rejectedCount, rejected: [{ sourceRecordId, reason }], incomeCents, expenseCents } }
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
  // Synchronous operation guard (FR3, P1.2b note): the generation check above runs AFTER
  // dispatch, so it cannot stop two handlers from dispatching in the same tick — the UI
  // disables the buttons during operations, but React has not re-rendered yet when two
  // clicks land in the same tick. This ref holds the generation of the operation currently
  // in flight, or null. Each handler claims it synchronously at entry — a second handler
  // in the same tick is refused — and only the owning generation may release it in finally.
  const activeOperationRef = useRef(null);
  function tryBeginOperation(generation) {
    if (activeOperationRef.current !== null) return false;
    activeOperationRef.current = generation;
    return true;
  }
  function endOperation(generation) {
    if (activeOperationRef.current === generation) activeOperationRef.current = null;
  }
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

  // Why a row is held back from the batch plan even though the preview classifies it
  // safeMissing — the same two holdbacks the batch-plan builder enforces (Commissions
  // rows and $0/negative rows). A held-back row is unresolved, not eligible: it must
  // never clear uncertainty by itself.
  function heldBackReason(item) {
    if (isCommissionsCategory(item.categoryName)) {
      return "This row is held back from automatic import (Commissions category — it may already be recorded as a real-estate purchase under a different category) and is not in the current batch plan — requires manual review.";
    }
    if (isZeroOrNegativeAmount(item.financialEventRow?.amount)) {
      return "This row is held back from automatic import ($0 or negative amount — no financial impact to record) and is not in the current batch plan — requires manual review.";
    }
    return "This row is not in the current batch plan — requires manual review.";
  }

  // Reconciles rows a partial failure left uncertain against a fresh preview's per-row
  // classifications: an uncertain row the preview now calls alreadyRepresented is
  // represented (no write needed); one it calls safeMissing AND the batch plan actually
  // lists as eligible is still eligible in the new batch, so its outcome is
  // known-not-imported; a safeMissing row the batch plan does NOT list is held back
  // (Commissions or $0) and moves to the unresolved list instead of clearing. A
  // skippedByCutoff or invalidDate row stays uncertain — the cutoff check runs BEFORE
  // the own-id check, so exclusion by the cutoff is NOT evidence the row was never
  // imported (and an invalid date proves nothing about import either). Any other
  // classification moves the row to the unresolved list with the preview's reason.
  // Rows the preview doesn't mention stay uncertain — never assume them resolved.
  // The changed flag is per year (fix round 4, nonblocking a): a reconciliation in one
  // year must not rewrite every other year's result object.
  function reconcileUncertainWithPreviewItems(items, eligibleSourceRecordIds) {
    if (!Array.isArray(items) || items.length === 0) return;
    const byId = new Map(items.map((item) => [item.sourceRecordId, item]));
    const eligibleIds = eligibleSourceRecordIds instanceof Set ? eligibleSourceRecordIds : new Set();
    setApprovedYearResults((current) => {
      const hasUncertain = Object.values(current).some((result) => (result.uncertainSourceRecordIds || []).length > 0);
      if (!hasUncertain) return current;
      let anyChanged = false;
      const next = { ...current };
      for (const [year, result] of Object.entries(current)) {
        const uncertainIds = result.uncertainSourceRecordIds || [];
        if (uncertainIds.length === 0) continue;
        // The represented list is normalized against the completed union on
        // every reconciliation: a row this session already completed must never
        // also be credited as represented (fix round 5, P1 — a fresh preview
        // classifies completed rows as alreadyRepresented, and appending them
        // blindly double-counts the batch).
        const completedSet = new Set(result.completedSourceRecordIds || []);
        const represented = [...(result.alreadyRepresentedSourceRecordIds || [])].filter((id) => !completedSet.has(id));
        const rejected = [...(result.rejected || [])];
        const stillUncertain = [];
        let uncertainCount = result.uncertainCount || 0;
        let yearChanged = represented.length !== (result.alreadyRepresentedSourceRecordIds || []).length;
        for (const id of uncertainIds) {
          const item = byId.get(id);
          if (!item) { stillUncertain.push(id); continue; }
          if (item.classification === "alreadyRepresented") {
            yearChanged = true;
            uncertainCount = Math.max(0, uncertainCount - 1);
            // A completed row is resolved as imported, not as represented —
            // it leaves uncertainty without entering the represented list.
            if (!completedSet.has(id) && !represented.includes(id)) represented.push(id);
          } else if (item.classification === "safeMissing") {
            // Eligible means the row is actually in the new batch plan — a
            // safeMissing row held back from the plan is unresolved, not eligible.
            if (eligibleIds.has(id)) {
              yearChanged = true;
              uncertainCount = Math.max(0, uncertainCount - 1);
            } else {
              yearChanged = true;
              uncertainCount = Math.max(0, uncertainCount - 1);
              rejected.push({ sourceRecordId: id, reason: heldBackReason(item) });
            }
          } else if (item.classification === "skippedByCutoff" || item.classification === "invalidDate") {
            // Exclusion by the cutoff (or an invalid date) is not evidence of
            // non-import — keep the uncertainty until a retry or a later preview
            // classifies the row authoritatively.
            stillUncertain.push(id);
          } else {
            yearChanged = true;
            uncertainCount = Math.max(0, uncertainCount - 1);
            rejected.push({ sourceRecordId: id, reason: typeof item.reason === "string" && item.reason ? item.reason : "This row cannot be imported automatically. Re-preview before approving." });
          }
        }
        if (yearChanged) {
          anyChanged = true;
          const bySourceRecordId = new Map();
          for (const entry of rejected) bySourceRecordId.set(entry.sourceRecordId, entry);
          next[year] = {
            ...result,
            alreadyRepresentedSourceRecordIds: represented,
            rejected: [...bySourceRecordId.values()],
            rejectedCount: bySourceRecordId.size,
            uncertainSourceRecordIds: stillUncertain,
            uncertainCount: Math.max(stillUncertain.length, uncertainCount),
          };
        }
      }
      return anyChanged ? next : current;
    });
  }

  async function runPreview() {
    const generation = generationRef.current + 1;
    // Synchronous admission guard (FR3, P1.2b note): refuse to dispatch while another
    // preview or approval is in flight. Checked and claimed synchronously at handler
    // entry, before any state change or fetch, so two clicks in the same tick can never
    // both dispatch.
    if (!tryBeginOperation(generation)) return;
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
      // A fresh preview can resolve uncertainty a partial failure left behind — see
      // reconcileUncertainWithPreviewItems. Its per-row classifications are the
      // reconciliation evidence; a row it doesn't mention stays uncertain. The
      // eligible IDs come from the batch plan itself: a safeMissing row the plan
      // does not list is held back, not eligible (fix round 4, P1.2c).
      const eligibleSourceRecordIds = new Set((body.batchPlan?.eligibleByYear || []).flatMap((batch) => batch.sourceRecordIds || []));
      reconcileUncertainWithPreviewItems(body.preview?.items, eligibleSourceRecordIds);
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
      // Only the owning operation releases the slot and clears the loading flag: a stale
      // operation's finally must never idle the UI while a newer one runs.
      endOperation(generation);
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

  // Records a partial RPC failure truthfully: rows in completed chunks ARE resolved
  // (the route confirmed them — inserted or already present, per its aggregate
  // counts), rows in chunks that never ran are UNCERTAIN — their outcome is unknown,
  // never "not imported". The batch stays in the local plan (the error path never
  // removes it), so the same batch can be retried or reconciled by a fresh preview.
  //
  // Exhaustive accounting (fix round 4, P1.2): the partial response carries the same
  // structured classification outcomes as a success — already-represented rows enter
  // the represented bucket (unless this session already resolved them), genuinely
  // unsafe rows enter the unresolved list — so no known outcome is lost with the
  // unknown rows. And the union is disjoint: newly completed IDs leave uncertainty
  // (a second partial failure where a formerly unknown row commits must not leave it
  // both completed and uncertain), and known rejections are applied to the uncertain
  // list too. The unknown count is authoritative and preserved even when the receipt
  // carries no row IDs — a count with no IDs can never be reconciled away, only
  // carried, and the year never reads Done from it.
  //
  // Fix round 5, P1: the transitions are disjoint in both directions. A row the
  // response reports as cutoff-excluded ("excludedByCutoff") is UNKNOWN, not
  // resolved — exclusion by the cutoff is a filter, not evidence of non-import —
  // so it enters uncertainty instead of the unresolved list. And a previously
  // rejected row retried in this batch that this response neither re-rejects nor
  // completes nor represents was in a chunk that never ran (or the receipt omitted
  // its IDs): it moves to uncertain explicitly instead of vanishing from both
  // lists. The represented list is normalized against the completed union, so a
  // row that completes in this attempt leaves the represented list.
  //
  // Fix round 6, P1: the same transition rules apply to filter outcomes with
  // prior proof. A cutoff-excluded row this session already completed or
  // represented stays resolved — a later filter must not undo a known
  // successful historical receipt. And an invalid-date refusal ("invalidDate")
  // proves nothing about import for a row already uncertain: it keeps its
  // uncertainty instead of clearing to "not imported" (a row never uncertain
  // before is refused as a current attempt below).
  function recordPartialFailure(batch, body) {
    const completedIds = Array.isArray(body.completedSourceRecordIds) ? body.completedSourceRecordIds : [];
    const unknownIds = Array.isArray(body.unknownSourceRecordIds) ? body.unknownSourceRecordIds : [];
    const unknownCount = typeof body.unknownCount === "number" ? body.unknownCount : unknownIds.length;
    const rejectedEntries = Array.isArray(body.rejected) ? body.rejected : [];
    setApprovedYearResults((current) => {
      const prior = current[batch.year];
      const priorUncertainIds = prior?.uncertainSourceRecordIds || [];
      // Historical receipts that prove a row resolved — never undone by a later
      // filter outcome (fix round 6, P1).
      const completedSet = new Set(completedIds);
      const priorCompletedIds = new Set(prior?.completedSourceRecordIds || []);
      const completedUnion = new Set([...priorCompletedIds, ...completedSet]);
      const priorRepresentedIds = new Set(prior?.alreadyRepresentedSourceRecordIds || []);
      // An invalid-date refusal for a row already uncertain preserves its
      // uncertainty (fix round 6, nonblocking parallel improvement): it must
      // not clear uncertainty the way a genuine rejection does.
      const preservedInvalidIds = new Set(rejectedEntries.filter((entry) => entry.outcome === "invalidDate").map((entry) => entry.sourceRecordId).filter((id) => priorUncertainIds.includes(id) && !completedUnion.has(id) && !priorRepresentedIds.has(id)));
      // Newly completed IDs leave uncertainty; known rejections do too (they are
      // resolved as unimportable, not unknown); rows the response neither completes
      // nor rejects stay uncertain.
      const rejectedIds = new Set(rejectedEntries.map((entry) => entry.sourceRecordId));
      const clearingRejectedIds = new Set([...rejectedIds].filter((id) => !preservedInvalidIds.has(id)));
      const keptUncertainIds = priorUncertainIds.filter((id) => !completedSet.has(id) && !clearingRejectedIds.has(id));
      const newUncertainIds = unknownIds.filter((id) => !keptUncertainIds.includes(id) && !completedSet.has(id) && !clearingRejectedIds.has(id));
      // Cutoff-excluded rows are unknown, not resolved — they enter uncertainty
      // even though the response names them in its rejected list — unless this
      // session already proved them resolved (completed or represented).
      const excludedIds = new Set(rejectedEntries.filter((entry) => entry.outcome === "excludedByCutoff").map((entry) => entry.sourceRecordId));
      const excludedUncertainIds = [...excludedIds].filter((id) => !completedUnion.has(id) && !priorRepresentedIds.has(id) && !keptUncertainIds.includes(id) && !newUncertainIds.includes(id));
      // Represented rows the response reports, minus rows this session already
      // resolved (the completed set) — one row, one bucket.
      const newlyRepresentedIds = rejectedEntries
        .filter((entry) => entry.outcome === "alreadyRepresented")
        .map((entry) => entry.sourceRecordId)
        .filter((id) => !completedUnion.has(id));
      const newlyRepresentedSet = new Set(newlyRepresentedIds);
      const alreadyRepresentedSourceRecordIds = [...new Set([...(prior?.alreadyRepresentedSourceRecordIds || []).filter((id) => !completedUnion.has(id)), ...newlyRepresentedIds])];
      // Genuinely unsafe rows accumulate by sourceRecordId; a row this attempt
      // resolved (requested and not rejected) drops out of the rejected list —
      // unless it was in a chunk that never ran, in which case it moves to
      // uncertain explicitly instead of vanishing. An invalid-date row that
      // keeps its uncertainty (above) is not a genuine rejection either.
      const unresolvedEntries = rejectedEntries.filter((entry) => entry.outcome !== "alreadyRepresented" && entry.outcome !== "excludedByCutoff" && !(entry.outcome === "invalidDate" && preservedInvalidIds.has(entry.sourceRecordId)));
      const unresolvedIds = new Set(unresolvedEntries.map((entry) => entry.sourceRecordId));
      const droppedRejectedIds = (prior?.rejected || [])
        .map((entry) => entry.sourceRecordId)
        .filter((id) => batch.sourceRecordIds.includes(id) && !unresolvedIds.has(id) && !completedSet.has(id) && !newlyRepresentedSet.has(id) && !excludedIds.has(id) && !keptUncertainIds.includes(id) && !newUncertainIds.includes(id) && !excludedUncertainIds.includes(id));
      const uncertainIds = [...keptUncertainIds, ...newUncertainIds, ...excludedUncertainIds, ...droppedRejectedIds];
      // The count can exceed the ID list (a receipt with no IDs) — preserve the
      // larger of the two, and never let a later failure shrink a count it cannot
      // account for: the count only falls when identified rows leave uncertainty.
      const resolvedUncertainCount = priorUncertainIds.length - keptUncertainIds.length;
      const uncertainCount = Math.max(uncertainIds.length, (prior?.uncertainCount || 0) - resolvedUncertainCount, unknownCount);
      const stillRejected = (prior?.rejected || []).filter((entry) => !batch.sourceRecordIds.includes(entry.sourceRecordId) || unresolvedIds.has(entry.sourceRecordId));
      const bySourceRecordId = new Map();
      for (const entry of [...stillRejected, ...unresolvedEntries]) bySourceRecordId.set(entry.sourceRecordId, entry);
      const rejected = [...bySourceRecordId.values()];
      return {
        ...current,
        [batch.year]: {
          ...prior,
          insertedCount: (prior?.insertedCount || 0) + (body.insertedCount || 0),
          skippedCount: (prior?.skippedCount || 0) + (body.skippedCount || 0),
          alreadyRepresentedSourceRecordIds,
          completedSourceRecordIds: [...new Set([...(prior?.completedSourceRecordIds || []), ...completedIds])],
          uncertainSourceRecordIds: uncertainIds,
          uncertainCount,
          rejected,
          rejectedCount: rejected.length,
          incomeCents: (prior?.incomeCents || 0) + (body.incomeCents || 0),
          expenseCents: (prior?.expenseCents || 0) + (body.expenseCents || 0),
        },
      };
    });
  }

  // Records an ambiguous approval failure: the request never reached the server (a
  // rejected fetch), the response was lost, or the server answered with a bare 500
  // carrying no partial outcome. Nothing is known about the requested rows that
  // this session has not already resolved — they may or may not have been written
  // — so only the previously UNRESOLVED requested rows become uncertain until a
  // fresh preview reconciles them. Rows this session already completed or
  // represented keep their known outcome: a lost response does not un-know them
  // (fix round 5, P1 — the old code added every requested row, so a lost retry
  // dragged 1000 known-completed rows back into uncertainty and a fresh preview
  // then credited them a second time as represented). A previously rejected row
  // this retry actually requested is NOT known-resolved — rejection proves only
  // that an earlier attempt refused it — so it moves to uncertain too, while
  // rejected rows this retry did not request keep their outcome (fix round 6,
  // P1). Never infer a write, and never call the rows "not imported". A 4xx
  // validation failure is NOT ambiguous (the server refused the request
  // outright), so it never reaches this function (fix round 4, P1.2e).
  function recordAmbiguousFailure(batch) {
    setApprovedYearResults((current) => {
      const prior = current[batch.year];
      const priorUncertainIds = prior?.uncertainSourceRecordIds || [];
      // Only completed and represented are historical receipts that prove a row
      // resolved. A prior rejection proves only that an earlier attempt refused
      // the row — not that it was never imported. A rejected row this ambiguous
      // retry actually requested may since have been inserted (the provider
      // corrected it, a fresh preview listed it eligible, the RPC wrote it, the
      // response was lost): it moves to uncertain so a fresh preview can
      // reconcile it, instead of staying "not imported" forever while the
      // preview calls it represented (fix round 6, P1). Rejected rows this
      // retry did NOT request keep their known outcome.
      const resolvedIds = new Set([
        ...(prior?.completedSourceRecordIds || []),
        ...(prior?.alreadyRepresentedSourceRecordIds || []),
      ]);
      const newUncertainIds = batch.sourceRecordIds.filter((id) => !priorUncertainIds.includes(id) && !resolvedIds.has(id));
      const uncertainIds = [...priorUncertainIds, ...newUncertainIds];
      const requestedRejectedIds = new Set(newUncertainIds.filter((id) => (prior?.rejected || []).some((entry) => entry.sourceRecordId === id)));
      const rejected = (prior?.rejected || []).filter((entry) => !requestedRejectedIds.has(entry.sourceRecordId));
      return {
        ...current,
        [batch.year]: {
          ...prior,
          insertedCount: prior?.insertedCount || 0,
          skippedCount: prior?.skippedCount || 0,
          alreadyRepresentedSourceRecordIds: prior?.alreadyRepresentedSourceRecordIds || [],
          completedSourceRecordIds: prior?.completedSourceRecordIds || [],
          uncertainSourceRecordIds: uncertainIds,
          uncertainCount: Math.max(uncertainIds.length, (prior?.uncertainCount || 0) + newUncertainIds.length),
          rejected,
          rejectedCount: rejected.length,
          incomeCents: prior?.incomeCents || 0,
          expenseCents: prior?.expenseCents || 0,
        },
      };
    });
  }

  async function confirmApprove(batch) {
    const generation = generationRef.current + 1;
    // Synchronous admission guard (FR3, P1.2b note): same as runPreview — refuse to
    // dispatch while another preview or approval is in flight.
    if (!tryBeginOperation(generation)) return;
    generationRef.current = generation;
    setApprovingYear(batch.year); setConfirmingYear(null); setError("");
    // True once the server's response body was read: only then is the outcome
    // known (or known-refused). A failure before this point — the fetch itself
    // rejected, or the body could not be read — leaves the write outcome
    // unknown, and the catch below marks the requested rows uncertain
    // (fix round 4, P1.2e).
    let sawResponse = false;
    try {
      const response = await fetch("/api/rental/rentec-financial-history-import-approve", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ importBatchId, sourceRecordIds: batch.sourceRecordIds, cutoffDate: pinnedCutoffDate }),
      });
      const body = await response.json();
      sawResponse = true;
      if (!response.ok) {
        // A partial RPC failure is not a bare error: the response carries the truthful
        // partial outcome (completed chunk receipts + unknown rows). Record it and
        // surface the uncertainty — the year is never marked done on a partial failure,
        // and the unknown rows are never called "not imported".
        if (body?.partialFailure) {
          if (generationRef.current === generation) {
            recordPartialFailure(batch, body);
            setError(`The import stopped partway — ${body.insertedCount || 0} rows were committed before it failed, and ${body.unknownCount || 0} rows have an unknown outcome. Run a fresh preview to reconcile; the year is not marked done until every row is confirmed.`);
          }
          return;
        }
        // A bare 500 with no partial outcome is ambiguous — the server may have
        // committed chunks before failing, and this response says nothing about
        // them. Mark the requested rows uncertain (never infer a write). A 4xx is
        // different: the server refused the request outright, so nothing may have
        // been written and there is no unknown outcome to reconcile.
        if (response.status >= 500) {
          if (generationRef.current === generation) {
            recordAmbiguousFailure(batch);
            setError(`${body.error || "The import failed."} The outcome of the requested rows is unknown — run a fresh preview to reconcile; the year is not marked done until every row is confirmed.`);
          }
          return;
        }
        throw new Error(body.error);
      }
      // Guard the handler, not just the UI: if a refresh, edit, or reset superseded this
      // approval while it was in flight, its result must not mutate the new plan — the newer
      // preview is the source of truth, and a fresh preview shows the approval's effect.
      if (generationRef.current !== generation) return;
      // Session aggregate, not the latest attempt. Split the response by the route's
      // STRUCTURED outcome (never a reason-string parse): alreadyRepresented rows are
      // resolved with no write needed; only outcome "rejected" rows are genuinely
      // unresolved; outcome "excludedByCutoff" rows are UNKNOWN (the cutoff is a
      // filter, not evidence of non-import) and stay uncertain — unless this session
      // already proved them resolved (completed or represented), which a later
      // filter must not undo (fix round 6, P1). Outcome "invalidDate" is a
      // current-attempt refusal, except for a row already uncertain: it keeps its
      // uncertainty instead of clearing to "not imported" (fix round 6,
      // nonblocking parallel improvement). One row, one bucket: a row this session
      // already resolved (it was in the completed set of an earlier attempt) must
      // NOT also be counted as already represented when the retry reports it — the
      // completed set is the session's resolved set for exactly this partition, and
      // the represented list is normalized against it on every response, so a row
      // that completes in this attempt leaves the represented list (fix round 4,
      // P1.1; fix round 5, P1). The completed set grows with every response (the
      // route returns it on success too), so a later retry can never re-credit rows
      // an earlier call resolved (fix round 4, P1.1). Uncertainty this attempt
      // resolves (a requested row is inserted, represented, or unresolved — never
      // still unknown) drops out of the uncertain list; rows this attempt did not
      // request stay uncertain. Dollar totals are cumulative amounts requested
      // across attempts, not unique financial amounts — the UI labels them that
      // way below.
      setApprovedYearResults((current) => {
        const prior = current[batch.year];
        const rejectedEntries = body.rejected || [];
        const representedEntries = rejectedEntries.filter((entry) => entry.outcome === "alreadyRepresented");
        const excludedEntries = rejectedEntries.filter((entry) => entry.outcome === "excludedByCutoff");
        const excludedIds = new Set(excludedEntries.map((entry) => entry.sourceRecordId));
        const priorUncertainIds = prior?.uncertainSourceRecordIds || [];
        const completedIds = new Set([...(prior?.completedSourceRecordIds || []), ...((body.completedSourceRecordIds || []))]);
        const priorRepresentedIds = new Set(prior?.alreadyRepresentedSourceRecordIds || []);
        // An invalid-date refusal for a row already uncertain preserves its
        // uncertainty (fix round 6, nonblocking parallel improvement).
        const preservedInvalidIds = new Set(rejectedEntries.filter((entry) => entry.outcome === "invalidDate").map((entry) => entry.sourceRecordId).filter((id) => priorUncertainIds.includes(id) && !completedIds.has(id) && !priorRepresentedIds.has(id)));
        const unresolvedEntries = rejectedEntries.filter((entry) => entry.outcome !== "alreadyRepresented" && entry.outcome !== "excludedByCutoff" && !(entry.outcome === "invalidDate" && preservedInvalidIds.has(entry.sourceRecordId)));
        const unresolvedIds = new Set(unresolvedEntries.map((entry) => entry.sourceRecordId));
        const newlyRepresentedIds = representedEntries
          .map((entry) => entry.sourceRecordId)
          .filter((id) => !completedIds.has(id));
        const alreadyRepresentedSourceRecordIds = [...new Set([...(prior?.alreadyRepresentedSourceRecordIds || []).filter((id) => !completedIds.has(id)), ...newlyRepresentedIds])];
        const requestedUncertainIds = priorUncertainIds.filter((id) => batch.sourceRecordIds.includes(id));
        const resolvedUncertainCount = requestedUncertainIds.filter((id) => !excludedIds.has(id) && !preservedInvalidIds.has(id)).length;
        // Cutoff-excluded rows enter uncertainty — unless this session already
        // proved them resolved (completed or represented): a later filter must
        // not undo a known successful historical receipt (fix round 6, P1).
        const excludedUncertainIds = [...excludedIds].filter((id) => !completedIds.has(id) && !priorRepresentedIds.has(id));
        const stillUncertainIds = [...new Set([...priorUncertainIds.filter((id) => !batch.sourceRecordIds.includes(id)), ...excludedUncertainIds, ...preservedInvalidIds])];
        const uncertainCount = Math.max(stillUncertainIds.length, (prior?.uncertainCount || 0) - resolvedUncertainCount);
        // Unresolved rejections accumulate by sourceRecordId — except a row this attempt
        // resolved (requested and not rejected) drops out of the rejected list, since it
        // is now imported whether this call or a concurrent one inserted it.
        const stillRejected = (prior?.rejected || []).filter((entry) => !batch.sourceRecordIds.includes(entry.sourceRecordId) || unresolvedIds.has(entry.sourceRecordId));
        const bySourceRecordId = new Map();
        for (const entry of [...stillRejected, ...unresolvedEntries]) bySourceRecordId.set(entry.sourceRecordId, entry);
        const rejected = [...bySourceRecordId.values()];
        return {
          ...current,
          [batch.year]: {
            ...prior,
            insertedCount: (prior?.insertedCount || 0) + body.insertedCount,
            skippedCount: (prior?.skippedCount || 0) + body.skippedCount,
            alreadyRepresentedSourceRecordIds,
            completedSourceRecordIds: [...completedIds],
            uncertainSourceRecordIds: stillUncertainIds,
            uncertainCount,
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
      // Confirmed import into financial_events (a Summary input): drop the
      // cached dashboard payload so the next read refetches — but only
      // when this approval actually inserted rows (an all-represented
      // approval wrote nothing). Partial/ambiguous failures return early
      // above and never reach this line (FR1 P1.3).
      if ((body.insertedCount || 0) > 0) invalidateRentalDashboardPayload();
    } catch (caught) {
      // A stale failure must not overwrite the newer operation's error state (or clear a
      // newer plan's error); only the current generation reports its own failure. A
      // failure before the response was read (fetch rejected, body unreadable) is
      // ambiguous — the write outcome is unknown, so the requested rows become
      // uncertain until a fresh preview reconciles them (fix round 4, P1.2e).
      if (generationRef.current === generation) {
        setError(caught.message);
        if (!sawResponse) recordAmbiguousFailure(batch);
      }
    }
    finally {
      // Only the owning operation releases the slot and clears the approving flag: a
      // stale approval's finally must never clear a newer operation's state.
      if (activeOperationRef.current === generation) {
        activeOperationRef.current = null;
        setApprovingYear(null);
      }
    }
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
              // Three distinct labels, never conflated: confirmed inserted this session,
              // already represented (no write needed), and unresolved/unknown. A year is
              // Done only when this session's approval for the year was complete (nothing
              // rejected, nothing uncertain) AND no fresh preview lists the year as pending
              // again. A year with rejections, with unknown rows, or with newly eligible
              // rows after a fresh preview, is never Done.
              const uncertainCount = result?.uncertainCount || 0;
              // Represented = rows reported alreadyRepresented and not already
              // resolved this session — the ID list ONLY. The RPC's per-attempt
              // skippedCount is NOT added here: it counts skip attempts, not
              // unique rows, and summing attempts into a unique-row headline
              // over-credits every retried skip (fix round 5, P1). Skip
              // attempts are shown separately in the footnote below.
              const representedCount = result?.alreadyRepresentedSourceRecordIds?.length || 0;
              const isDone = Boolean(result) && result.rejectedCount === 0 && uncertainCount === 0 && !batch;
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
                  {isDone ? <span className="font-bold text-emerald-700 dark:text-emerald-400">Done — {result.insertedCount} imported{representedCount > 0 ? ` · ${representedCount} already represented` : ""}</span>
                    : batch ? (<span>
                      {isApproving ? <span className="font-bold text-slate-500 dark:text-slate-400">Approving…</span>
                        : isNext ? <span className="font-bold text-sky-700 dark:text-sky-400">Ready</span>
                        : <span className="text-slate-400 dark:text-slate-500">Waiting for earlier years</span>}
                      {result ? <span className="mt-1 block text-xs font-bold text-slate-500 dark:text-slate-400">Previously imported {result.insertedCount}{representedCount > 0 ? ` · ${representedCount} already represented` : ""}</span> : null}
                    </span>)
                    : result ? <span className="font-bold text-amber-700 dark:text-amber-400">Imported {result.insertedCount} — {result.rejectedCount} not imported{representedCount > 0 ? ` · ${representedCount} already represented` : ""}</span>
                    : <span className="text-slate-400 dark:text-slate-500">Waiting for earlier years</span>}
                  {rejectionGroups.length > 0 ? <span className="mt-1 block text-xs text-slate-500 dark:text-slate-400">
                    {rejectionGroups.map(({ reason, count }) => <span key={reason} className="block">{count} row{count === 1 ? "" : "s"}: {reason}</span>)}
                  </span> : null}
                  {result && uncertainCount > 0 ? <span className="mt-1 block text-xs font-bold text-amber-700 dark:text-amber-400">
                    {uncertainCount} row{uncertainCount === 1 ? "" : "s"} from an interrupted attempt {uncertainCount === 1 ? "has" : "have"} an unknown outcome — run a fresh preview to reconcile.
                  </span> : null}
                  {result ? <span className="mt-1 block text-xs font-bold text-slate-500 dark:text-slate-400">
                    Dollar totals are cumulative amounts requested across attempts, not unique financial amounts — a row retried between attempts can repeat.{result.skippedCount > 0 ? ` ${result.skippedCount} row${result.skippedCount === 1 ? "" : "s"} skipped as already present — counted per attempt, so a row retried between attempts can repeat.` : ""}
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

      {batchPlan ? <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
        Amounts in a pending row are the amounts in that batch (requested, not yet imported); amounts in a completed year are cumulative amounts requested across attempts, not unique financial amounts.
      </p> : null}
    </div>
  </section>;
}
