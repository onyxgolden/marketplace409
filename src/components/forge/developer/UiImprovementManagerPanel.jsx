"use client";
import { useCallback, useMemo, useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import {
  ForgeEmptyState,
  ForgeErrorState,
  ForgeLoadingState,
} from "@/components/forge/ForgeStates";

const SEVERITY_CLASS = {
  critical: "border-rose-400 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-200",
  high: "border-orange-300 bg-orange-50 text-orange-900 dark:border-orange-800 dark:bg-orange-950/30 dark:text-orange-200",
  medium: "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200",
  low: "border-slate-300 bg-slate-50 text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300",
};

const STATUS_LABEL = {
  new: "New", reviewed: "Reviewed", rejected: "Rejected",
  revision_requested: "Revision requested", preview_approved: "Preview approved",
};

const CATEGORY_LABEL = {
  horizontal_overflow: "Horizontal overflow", clipped_or_truncated_control: "Clipped/truncated control",
  unreadable_contrast: "Unreadable contrast", missing_dark_mode_foreground: "Missing dark-mode foreground",
  overlapping_content: "Overlapping content", empty_state_layout_defect: "Empty-state layout defect",
  inconsistent_spacing: "Inconsistent spacing", undersized_touch_target: "Undersized touch target",
  missing_accessible_name: "Missing accessible name", keyboard_focus_visibility: "Keyboard focus visibility",
  breakpoint_regression: "Breakpoint regression", loading_error_status_communication: "Loading/error status communication",
  misleading_chart: "Misleading chart",
};

const ACTIONS = [
  { action: "review", label: "Review" },
  { action: "reject", label: "Reject" },
  { action: "request_revision", label: "Request revision" },
  { action: "approve_preview", label: "Approve preview" },
];

function Detail({ label, children }) {
  return (
    <div className="mt-3">
      <div className="text-xs font-black uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 text-sm text-slate-700 dark:text-slate-300">{children}</div>
    </div>
  );
}

function DetailList({ label, items }) {
  // Defensive: a malformed/legacy row must never crash the panel on
  // items.map (fix979 -- the sync RPC now enforces the contract, but
  // the render path does not trust the payload blindly either).
  const safeItems = Array.isArray(items) ? items.filter((item) => typeof item === "string") : [];
  return (
    <div className="mt-3">
      <div className="text-xs font-black uppercase tracking-wide text-slate-500">{label}</div>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-slate-700 dark:text-slate-300">
        {safeItems.map((item) => <li key={item}>{item}</li>)}
      </ul>
    </div>
  );
}

function FindingCard({ finding, onAction, actionPending }) {
  const [expanded, setExpanded] = useState(false);
  const isSubjective = finding.findingClass === "subjective";

  return (
    <article className="rounded-2xl border border-slate-200 bg-white p-5 text-slate-950 shadow-sm dark:border-slate-700 dark:bg-slate-900 dark:text-slate-50">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-black uppercase tracking-wide text-slate-500">
              {isSubjective ? "Subjective suggestion" : "Deterministic finding"}
            </span>
            {!isSubjective ? (
              <span className={`rounded-full border px-2 py-0.5 text-xs font-black ${SEVERITY_CLASS[finding.severity] || SEVERITY_CLASS.low}`}>
                {finding.severity}
              </span>
            ) : null}
            <span className="rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300">
              confidence: {finding.confidence}
            </span>
            <span className="rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {STATUS_LABEL[finding.status] || finding.status}
            </span>
          </div>
          <h3 className="mt-2 text-lg font-black">{CATEGORY_LABEL[finding.category] || finding.category}</h3>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            {finding.application} — {finding.routePath} — {finding.viewport}
            {finding.affectedComponent ? ` — ${finding.affectedComponent}` : ""}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="min-h-11 shrink-0 rounded-xl border border-slate-300 px-3 py-2 text-xs font-black text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          {expanded ? "Hide detail" : "Show detail"}
        </button>
      </div>

      {expanded ? (
        <div className="mt-2 border-t border-slate-100 pt-3 dark:border-slate-800">
          <Detail label="Screenshot evidence">
            <code className="break-all text-xs">{finding.screenshotHash}</code>
          </Detail>
          <Detail label="Plain-language explanation">{finding.explanation}</Detail>
          <Detail label="Proposed improvement">{finding.proposedImprovement}</Detail>
          <DetailList label="Probable source files" items={finding.probableSourceFiles} />
          <DetailList label="Validation requirements" items={finding.validationRequirements} />
          <DetailList label="Prohibited scope" items={finding.prohibitedScope} />
          <Detail label="Rollback description">{finding.rollbackDescription}</Detail>
        </div>
      ) : null}

      <div className="mt-4 flex flex-wrap gap-2 border-t border-slate-100 pt-4 dark:border-slate-800">
        {ACTIONS.map(({ action, label }) => (
          <button
            key={action}
            type="button"
            disabled={actionPending}
            onClick={() => onAction(finding.findingId, action, finding.contentRevision)}
            className="min-h-11 rounded-xl border border-slate-300 px-3 py-2 text-xs font-black text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            {label}
          </button>
        ))}
      </div>
    </article>
  );
}

// Defensive payload validation (fix979): only renderable findings
// reach the cards. A row missing its evidence arrays (the shape the
// old sync RPC used to accept) is normalized to empty lists instead
// of crashing Show detail; a row without a usable id/class is
// dropped rather than rendered as a broken card.
function sanitizeFinding(finding) {
  if (!finding || typeof finding !== "object" || Array.isArray(finding)) return null;
  if (typeof finding.findingId !== "string" || !finding.findingId) return null;
  if (finding.findingClass !== "deterministic" && finding.findingClass !== "subjective") return null;
  const stringList = (value) => (Array.isArray(value)
    ? value.filter((item) => typeof item === "string")
    : []);
  return {
    ...finding,
    // Revision binding (fix980): keep only a usable revision token;
    // a legacy row without one sends null and the server refuses the
    // decision as stale instead of deciding unseen content.
    contentRevision: typeof finding.contentRevision === "string" && finding.contentRevision
      ? finding.contentRevision
      : null,
    probableSourceFiles: stringList(finding.probableSourceFiles),
    validationRequirements: stringList(finding.validationRequirements),
    prohibitedScope: stringList(finding.prohibitedScope),
  };
}

async function fetchProposals() {
  const res = await fetch("/api/forge/developer/ui-improvement-manager/proposals");
  const payload = await res.json();
  if (!res.ok) throw new Error(payload.error || "Unable to load UI improvement proposals.");
  if (!Array.isArray(payload.findings)) {
    throw new Error("Unable to load UI improvement proposals.");
  }
  return payload.findings.map(sanitizeFinding).filter(Boolean);
}

export default function UiImprovementManagerPanel() {
  // Proposal list: stale-while-revalidate. The last saved list stays on
  // screen while a background revalidate is in flight; the review/reject
  // actions below still apply their server responses as local updates.
  const { data, error, isLoading, isRefreshing, refresh, mutate } = useStaleWhileRevalidate(
    "ui-improvement:proposals",
    fetchProposals,
    { ttlMs: 60_000 },
  );
  const findings = data ?? null;
  const [pendingFindingId, setPendingFindingId] = useState(null);
  // Transient action failures (review/reject/etc.) -- separate from the list's
  // own load error, which the shared ForgeErrorState below renders.
  const [actionError, setActionError] = useState("");
  // No per-row overlay (fix979, ChatGPT P2): the old statusOverrides
  // map preferred this device's last action response over every
  // later fetch indefinitely, so after another device changed a
  // finding, a confirmed refresh still showed this device's stale
  // status/payload. The server-confirmed row now patches the shared
  // SWR cache directly (mutate): instant update, the patch's version
  // bump orphans any older in-flight fetch so it cannot undo the
  // confirmed action, and the revalidate below replaces the whole
  // list with server truth -- including other devices' changes.
  const visibleFindings = useMemo(() => findings ?? [], [findings]);

  const onAction = useCallback((findingId, action, expectedRevision) => {
    setPendingFindingId(findingId);
    setActionError("");
    fetch("/api/forge/developer/ui-improvement-manager/proposals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // Bind the decision to the exact content revision rendered
      // (fix980): if a sync changed the finding after this list
      // loaded, the server refuses with 409 instead of carrying the
      // decision onto unseen content.
      body: JSON.stringify({ findingId, action, expectedRevision }),
    })
      .then((res) => res.json().then((payload) => ({ res, payload })))
      .then(({ res, payload }) => {
        if (!res.ok) {
          // Stale revision: pull server truth so the reviewer sees
          // the current content before deciding again.
          if (res.status === 409) void refresh();
          throw new Error(payload.error || "Unable to update this proposal.");
        }
        const updated = sanitizeFinding(payload.finding);
        if (!updated || updated.findingId !== findingId) {
          throw new Error("Unable to update this proposal.");
        }
        // Patch the shared cache row with the server-confirmed
        // finding, then revalidate so the list converges to server
        // truth (another device's later change wins on refresh --
        // there is no overlay left to mask it). If the row is not in
        // this cache, mutate declines and the refresh alone reconciles.
        mutate((current) => (Array.isArray(current)
          && current.some((finding) => finding.findingId === findingId)
          ? current.map((finding) => (finding.findingId === findingId ? updated : finding))
          : undefined));
        return refresh();
      })
      .catch((actionError) => setActionError(actionError.message))
      .finally(() => setPendingFindingId(null));
  }, [refresh, mutate]);

  const deterministic = visibleFindings.filter((finding) => finding.findingClass === "deterministic");
  const subjective = visibleFindings.filter((finding) => finding.findingClass === "subjective");

  return (
    <main className="mx-auto max-w-5xl p-4 sm:p-8">
      <div className="text-xs font-black uppercase tracking-[0.18em] text-amber-700">Private Programmer Tools</div>
      <h1 className="mt-2 text-2xl font-black">UI Improvement Manager — proposals</h1>
      <p className="mt-2 max-w-3xl text-sm font-semibold leading-6 text-slate-600 dark:text-slate-400">
        Every item below was detected deterministically from measured page structure (layout geometry,
        computed styles, accessible names) against approved screenshot evidence — never a visual guess.
        &ldquo;Approve preview&rdquo; only marks a proposal for further owner action; it does not commit,
        push, open a pull request, merge, deploy, migrate, or touch Production by itself.
      </p>

      {actionError ? <p role="alert" className="mt-6 rounded-xl border border-rose-300 bg-rose-50 p-4 text-sm font-bold text-rose-900 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-200">{actionError}</p> : null}

      {!findings && isLoading ? (
        <div className="mt-6">
          <ForgeLoadingState label="Loading proposals…" />
        </div>
      ) : null}
      {!findings && error ? (
        <div className="mt-6">
          <ForgeErrorState title={error || "Unable to load UI improvement proposals."} onRetry={refresh} />
        </div>
      ) : null}
      {findings && isRefreshing ? <p role="status" className="mt-6 text-xs font-bold text-slate-400 dark:text-slate-500">Updating…</p> : null}
      {findings && error ? (
        <p role="status" className="mt-6 text-xs font-bold text-slate-400 dark:text-slate-500">
          Could not refresh — showing the last saved proposals.
        </p>
      ) : null}

      {findings && visibleFindings.length === 0 ? (
        <div className="mt-6">
          <ForgeEmptyState
            headline="No findings yet."
            guidance="Run the FB-UI-1 screenshot-evidence CLI, then the FB-UI-2 finding-engine CLI, then syncProposalsToSupabase.mjs against ui-improvement-manager/evidence/latest to populate this list."
          />
        </div>
      ) : null}

      {deterministic.length > 0 ? (
        <section className="mt-6 space-y-4">
          <h2 className="text-sm font-black uppercase tracking-wide text-slate-500">Deterministic findings ({deterministic.length})</h2>
          {deterministic.map((finding) => (
            <FindingCard key={finding.findingId} finding={finding} onAction={onAction} actionPending={pendingFindingId === finding.findingId} />
          ))}
        </section>
      ) : null}

      {subjective.length > 0 ? (
        <section className="mt-8 space-y-4">
          <h2 className="text-sm font-black uppercase tracking-wide text-slate-500">Subjective suggestions ({subjective.length}) — not defects</h2>
          {subjective.map((finding) => (
            <FindingCard key={finding.findingId} finding={finding} onAction={onAction} actionPending={pendingFindingId === finding.findingId} />
          ))}
        </section>
      ) : null}
    </main>
  );
}
