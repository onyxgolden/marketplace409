"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { WP_STATUS, WP_PACKAGE_TYPES, WP_PACKAGE_TYPES_BY_MODE, WP_PRIORITIES, allowedTransitionsFrom, findTransition, defaultGatesFor, inferEffectiveMode, formatPackageCode, latestCancellationTransition, cancellationActorLabel } from "@/domains/work-management/workPackage.js";
import WorkPackageLinks from "./WorkPackageLinks.jsx";
import WorkPackagePermitAnnotations from "./WorkPackagePermitAnnotations.jsx";
import WorkPackageDocuments from "./WorkPackageDocuments.jsx";
import WorkPackageDrawingReadiness, { ActionConfirmation } from "./WorkPackageDrawingReadiness.jsx";
import WorkPackageCraftAssignments from "./WorkPackageCraftAssignments.jsx";
import WorkPackageSteps from "./WorkPackageSteps.jsx";
import WorkPackagePlanningProcess from "./WorkPackagePlanningProcess.jsx";
import WorkPackageMilestones from "./WorkPackageMilestones.jsx";
import WorkPackageManpowerCurve from "./WorkPackageManpowerCurve.jsx";
import WorkPackageBudgetPanel from "./WorkPackageBudgetPanel.jsx";
import WorkPackageChangeOrders from "./WorkPackageChangeOrders.jsx";
import PackageDashboard from "./PackageDashboard.jsx";
import { parseDetailFocus, serializeDetailFocus } from "@/application/work-management/packageDashboard";
import WorkPackageBusts from "./WorkPackageBusts.jsx";
import WorkPackageFieldVerification, { FieldVerificationSummary } from "./WorkPackageFieldVerification.jsx";
import { withPageQuery } from "./workspaceQuery.js";
import { PackagePageProvider } from "./packagePageContext.jsx";
import WorkPackageProjectLink from "./WorkPackageProjectLink.jsx";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard.js";
import { formatServerInstant } from "@/lib/serverDates";
import { PLANNING_PROCESS_COMPLEXITIES, complexityLabel } from "@/domains/work-management/planningProcess.js";

const input = "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm";
const label = "block text-xs font-medium text-slate-600 mb-1";
const btn = "rounded-lg px-3 py-1.5 text-sm font-medium disabled:opacity-50";
const btnPrimary = `${btn} bg-slate-900 text-white hover:bg-slate-700`;
const btnGhost = `${btn} border border-slate-300 text-slate-700 hover:bg-slate-50`;

// UI-density redesign: 11 tabs. Tab order: the schedule
// spine (Work steps, then the Planning process build checklist, then
// Milestones) follows the package overview; Budget & Change Orders sits
// after the IFA→IFC redlines per the brief; Busts follows Budget, since a
// bust is most often resolved by a change order; Field verification follows
// Busts, since a verification often finds the variance a bust records.
const TABS = [
  { id: "overview", label: "Overview" },
  { id: "steps", label: "Work steps" },
  { id: "planning", label: "Planning Checklist" },
  { id: "milestones", label: "Milestones" },
  { id: "permits", label: "Permits" },
  { id: "redlines", label: "IFA→IFC redlines" },
  { id: "budget", label: "Budget & Change Orders" },
  { id: "busts", label: "Busts" },
  { id: "field-verification", label: "Field verification" },
  { id: "documents", label: "Documents" },
  { id: "activity", label: "Activity / Audit" },
];

// Friendly labels for the canonical gate keys (WP_GATES). The selector is
// driven by defaultGatesFor(package_type); labels are display-only.
const GATE_LABELS = {
  scope: "Scope", design: "Design / drawings", predecessor: "Predecessors",
  material: "Materials", crew: "Crew", permit: "Permits", site: "Site access",
  safety: "Safety", evidence: "Evidence", equipment_readiness: "Equipment readiness",
  inspection_prerequisite: "Inspection prerequisites", logistics: "Logistics",
};

function Field({ title, value }) {
  return (
    <div>
      <dt className="text-xs font-medium text-slate-500">{title}</dt>
      <dd className="mt-0.5 text-sm text-slate-900">{value ?? "—"}</dd>
    </div>
  );
}

// Edit-form state derived from a persisted package row. The date input
// keeps its controlled "" for an empty date; serialization to null happens
// in onSaveEdit (and the service normalizes "" again as defense, D6).
function editFormFromPackage(p) {
  return {
    title: p.title, description: p.description || "",
    project_id: p.project_id || "",
    planned_finish: p.planned_finish || "", property_id: p.property_id || "",
    mode: inferEffectiveMode(p), package_type: p.package_type || "other",
    planning_complexity: p.planning_complexity || "standard",
  };
}

export default function WorkPackageDetailClient({ initial, initialLinks = [], initialTab = "overview", workspaceParam = null, forgeProjectParam = null, ownerId = null, initialDetailFocus = null, projectLabel = null }) {
  const router = useRouter();
  const [pkg, setPkg] = useState(initial.package);
  const [transitions, setTransitions] = useState(initial.transitions);
  const [attestations, setAttestations] = useState(initial.attestations);
  const [baselines, setBaselines] = useState(initial.baselines);
  const [changes, setChanges] = useState(initial.scopeChanges);
  // Planning-process earned value for the Overview widget (null before
  // the migration applies, or when the package has no checklist yet —
  // the Planning tab creates it on first open). Refreshed with the
  // package, never cached separately, so a complexity edit re-reads it.
  const [planningSummary, setPlanningSummary] = useState(initial.planningSummary ?? null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState(() => editFormFromPackage(initial.package));
  // Slice-7 confirmation-placement fix (R1/R3): the Package Edit
  // confirmation, rendered inline at this section (in the edit form
  // footer while editing, below the Package header once the form
  // closes on save) — never at a card top, never a toast.
  const [editNotice, setEditNotice] = useState("");
  const [properties, setProperties] = useState(null);
  const [propertiesError, setPropertiesError] = useState("");
  const [transitionTarget, setTransitionTarget] = useState("");
  const [transitionCtx, setTransitionCtx] = useState("");
  const [attestation, setAttestation] = useState({ gate: "", statement: "" });
  const [baselineItems, setBaselineItems] = useState("");
  const [changeForm, setChangeForm] = useState({ changeType: "addition", description: "" });
  // D14: this used to reuse the shared, page-wide `error` state, so a
  // client-side "invalid JSON" message from Freeze baseline (on Overview)
  // kept showing on every other tab, with no dismiss control, until a full
  // reload. Scoped to its own section's local state, cleared on any new
  // attempt, so it can never outlive the section it belongs to.
  const [baselineError, setBaselineError] = useState("");
  // D1: the live audit found Freeze baseline producing no visible effect and
  // no message — root cause was an un-awaited refresh() racing the optimistic
  // setBaselines update (whichever resolved last silently won, with nothing
  // shown either way). freezeMessage is the plain-words confirmation the
  // Build Contract requires ("every save confirms... naming names, not raw
  // IDs"); refresh() is now awaited so the final state is deterministic.
  const [freezeMessage, setFreezeMessage] = useState("");
  // Approve-button fix (live-verified Nov 15 on WP-0008): approving a
  // post-freeze change used to ask for the NEW full scope membership
  // through a native prompt(). In the automated live browser that prompt
  // is auto-dismissed, so prompt() returned null and onDecide silently
  // returned without any request — Approve did nothing while Reject (no
  // prompt) worked. For a human it was no better: raw JSON from memory,
  // no pre-filled value, no view of the current list. Approval now opens
  // an inline editor pre-filled with the current baseline's membership,
  // in the page, like the Freeze baseline box — no native dialogs.
  const [decidingChangeId, setDecidingChangeId] = useState(null);
  const [approveMembership, setApproveMembership] = useState("");
  const [approveError, setApproveError] = useState("");
  // Fail-closed baseline resolution (fix round 1): when a change row
  // names an explicit baseline_version that is not in the loaded
  // baselines, approval is blocked rather than silently pre-filling from
  // the latest baseline. { changeId, version } or null.
  const [approveBlocked, setApproveBlocked] = useState(null);
  const [decideMessage, setDecideMessage] = useState("");
  const [costRefreshKey, setCostRefreshKey] = useState(0);
  // D7 delete affordance: server-derived eligibility (display only — the
  // delete RPC revalidates everything). Owner-only section; null hides it.
  const [deletionEligibility, setDeletionEligibility] = useState(initial.deletionEligibility ?? null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirmCode, setDeleteConfirmCode] = useState("");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const deleteTriggerRef = useRef(null);
  const deleteBusyRef = useRef(false);
  // UI-density redesign: tab state, initialized from the server-resolved
  // ?tab= deep link (unknown values fall back to Overview). Switching tabs
  // updates the URL (router.replace, no refetch of the already-loaded
  // package data) and preserves the ?workspace= selection when one is active.
  const [activeTab, setActiveTab] = useState(
    TABS.some((tab) => tab.id === initialTab) ? initialTab : "overview",
  );

  // Redlines-tab link-controls bug, fix round 1 (ChatGPT P1): the original
  // fix below only resynced `activeTab` on a soft navigation to a different
  // package — but every package-derived value in this component (`pkg`,
  // `transitions`, `attestations`, `baselines`, `changes`, `editForm`,
  // `deletionEligibility`) was still seeded once via a one-time `useState`
  // initializer, so a navigation from package A to package B could show B's
  // tab/heading while every piece of actual content and every mutation
  // target still referenced A — a real cross-package data-integrity risk,
  // not cosmetic. The real fix is in the parent route
  // (`src/app/forge/work/[packageId]/page.jsx`): `WorkPackageDetailClient`
  // is now keyed by `packageId`, so React fully unmounts and remounts this
  // component — resetting every `useState` initializer at once — on any
  // genuine package-identity change. The `activeTab` resync below still
  // matters for the one case a package-keyed remount does NOT cover: the
  // SAME package with a different `?tab=` deep link (e.g. browser
  // back/forward, or an external link to this package naming a different
  // tab) — the component instance survives that navigation, so the tab
  // still needs resyncing during render (same pattern as
  // CaptureEditorHost's prevSelectionId / PlanCanvas's prevTool in this
  // codebase) rather than in an effect, so the sync happens before the
  // stale tab ever paints. The IFA→IFC redlines tab itself never had the
  // "Link existing"/Designer-project-picker controls the original report
  // named — those belong to Documents (see WorkPackageDocuments.jsx).
  const [prevInitialTab, setPrevInitialTab] = useState(initialTab);
  if (initialTab !== prevInitialTab) {
    setPrevInitialTab(initialTab);
    setActiveTab(TABS.some((tab) => tab.id === initialTab) ? initialTab : "overview");
  }

  // Slice-7 review-gating fix: "Upload a controlled PDF" from a
  // drawing's review workspace carries that drawing's real metadata
  // into the intake form — a genuine prefill, never a placeholder
  // that looks filled. The prefill is consumed once by Documents on
  // mount, so a later direct visit to Documents starts empty.
  const [pendingIntakeDrawing, setPendingIntakeDrawing] = useState(null);
  function navigateToIntake(drawing) {
    setPendingIntakeDrawing(drawing);
    switchTab("documents");
  }

  // Field-verification deep link: a step row or a takeoff line asks
  // for the verifications of one target. The filter is state, not a
  // URL param — the panel applies it on mount and offers "Show all"
  // to clear it.
  const [fieldVerificationFilter, setFieldVerificationFilter] = useState(null);
  function navigateToFieldVerification(filter) {
    setFieldVerificationFilter(filter);
    switchTab("field-verification");
  }

  // D4 dashboard drill: a dashboard widget lands on a tab with a
  // focus (a craft, a change-order slice, a budget category, or the
  // control estimate). The focus is parsed from ?detailFocus= on load
  // (allowlist only — raw text never becomes a filter) and written
  // back to the URL on drill so the landing is shareable and survives
  // a reload. A manual tab switch clears the focus; the receiving
  // panel offers "Show all" / "Clear highlight" / "Back to dashboard".
  const [detailFocus, setDetailFocus] = useState(() => parseDetailFocus(initialDetailFocus));
  const [prevInitialDetailFocus, setPrevInitialDetailFocus] = useState(initialDetailFocus);
  if (initialDetailFocus !== prevInitialDetailFocus) {
    setPrevInitialDetailFocus(initialDetailFocus);
    setDetailFocus(parseDetailFocus(initialDetailFocus));
  }
  function writeDetailFocusParam(focus) {
    const params = new URLSearchParams(window.location.search);
    if (focus) params.set("detailFocus", serializeDetailFocus(focus));
    else params.delete("detailFocus");
    const query = params.toString();
    const url = query ? `${window.location.pathname}?${query}` : window.location.pathname;
    window.history.replaceState(window.history.state, "", url);
  }
  function drillTo(tab, focus) {
    setDetailFocus(focus);
    switchTab(tab, { keepFocus: true });
    writeDetailFocusParam(focus);
  }
  function clearFocus() {
    setDetailFocus(null);
    writeDetailFocusParam(null);
  }
  function backToDashboard() {
    setDetailFocus(null);
    writeDetailFocusParam(null);
    // Guarded for jsdom, which has no scrollIntoView.
    const dashboard = document.getElementById("package-dashboard");
    if (dashboard && typeof dashboard.scrollIntoView === "function") {
      dashboard.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }
  // The focus object shape is parseDetailFocus's: craft carries
  // craftKey, change-orders carries filter, budget-allocation carries
  // category, and estimate is its own kind (it highlights the control
  // estimate on the Budget tab).
  const craftFilter = detailFocus?.kind === "craft" ? detailFocus.craftKey : null;
  const changeOrdersFocus = detailFocus?.kind === "change-orders"
    ? detailFocus.filter
    : detailFocus?.kind === "estimate" ? "estimate" : null;
  const budgetHighlight = detailFocus?.kind === "budget-allocation" ? detailFocus.category : null;

  // D16: "Review linked records" on the Budget tab was a dead anchor
  // (#work-package-links only exists in the DOM while Overview is the
  // active tab — tabs are conditionally rendered, not merely hidden).
  // Switch to Overview first, then scroll to the Links section once it
  // mounts.
  function navigateToLinks() {
    switchTab("overview");
    requestAnimationFrame(() => {
      document.getElementById("work-package-links")?.scrollIntoView({ block: "start" });
    });
  }

  // This component sits ABOVE the PackagePageProvider it renders (the
  // provider wraps its returned tree), so its own fetches cannot read the
  // context — they use the server-validated scope straight from props.
  // Child panels read the same scope from the provider via usePageQuery().
  //
  // PR #861 fix round: the scope for package-scoped fetches comes from
  // the package's OWN current forge_project_id first, not only the
  // static page prop. The prop is validated at page load, but an
  // in-page project assignment (or a move in another tab) changes the
  // package's true scope immediately while the prop catches up only
  // after navigation — fetches in that window sent the stale scope
  // and failed closed 404 ("Work package not found" on a package
  // plainly on screen). pkg state is the freshest truth this page
  // has: initial.package is in-scope by construction, and every
  // refresh/link update rewrites it. When the package is unassigned,
  // the validated prop stands (the server only rendered this page
  // under a scope the package belonged to).
  const effectiveForgeProject = pkg?.forge_project_id ?? forgeProjectParam ?? "unassigned";
  const pageQuery = useCallback(
    (path) => withPageQuery(path, { workspace: workspaceParam, forgeProject: effectiveForgeProject }),
    [workspaceParam, effectiveForgeProject],
  );

  function switchTab(tab, options = {}) {
    if (!options.keepFocus) setDetailFocus(null);
    setActiveTab(tab);
    // Slice-7: preserve the page's existing query params. The old code
    // rebuilt the URL with only tab + workspace, silently dropping
    // ?forgeProject=, so every panel fetch after a tab switch lost its
    // project scope and failed closed 404 while the server-rendered
    // header still looked fine. The validated scope from props is
    // re-asserted so the URL can never lose it.
    const params = new URLSearchParams(window.location.search);
    if (tab !== "overview") params.set("tab", tab);
    else params.delete("tab");
    if (!options.keepFocus) params.delete("detailFocus");
    if (workspaceParam) params.set("workspace", workspaceParam);
    // Re-assert the package's true scope (see effectiveForgeProject),
    // so the URL can never keep a scope the package has moved out of.
    // With no scope known at all (never in production — the page
    // redirects to the chooser first), leave the URL untouched.
    if (pkg?.forge_project_id || forgeProjectParam) {
      params.set("forgeProject", effectiveForgeProject);
    }
    const query = params.toString();
    const url = query ? `${window.location.pathname}?${query}` : window.location.pathname;
    // D10: router.replace() goes through the App Router's navigation
    // transition machinery, which observably lagged the visible URL by one
    // click (clicking tab B showed B's content with the URL still reading
    // tab A, updating to B only on the next click). This write has no data
    // dependency — the package is already loaded — so the native History
    // API updates the address bar synchronously with the click instead.
    window.history.replaceState(window.history.state, "", url);
  }

  const allowed = allowedTransitionsFrom(pkg);
  const target = transitionTarget ? findTransition(pkg, transitionTarget) : null;
  // Slice A: the cancellation record for a cancelled package — the
  // newest cancel transition (actor, reason, time, from-status).
  // Keyed off the CURRENT status, not history: a package reopened from
  // cancelled shows no block. A cancelled package with no cancel row
  // (legacy data) still renders the block with the legacy fallbacks.
  const cancellation = pkg.status === WP_STATUS.CANCELLED
    ? latestCancellationTransition(transitions || [])
    : null;

  async function call(path, method, body) {
    setBusy(true);
    setError("");
    const response = await fetch(pageQuery(path), {
      method,
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    setBusy(false);
    if (!response.ok) setError(data.error || "Request failed.");
    return { response, data };
  }

  // Property options for the read-only label and the edit picker. The
  // package stores only the canonical slug; the label comes from the
  // owner's property list. Failing to load never blocks viewing the
  // package — the slug itself is the fallback label.
  useEffect(() => {
    let cancelled = false;
    fetch(pageQuery("/api/work-packages/property-options"))
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || "Unable to load properties.");
        return body.properties || [];
      })
      .then((options) => { if (!cancelled) setProperties(options); })
      .catch((caught) => { if (!cancelled) setPropertiesError(caught.message); });
    return () => { cancelled = true; };
  }, [pageQuery]);

  const propertyLabel = pkg.property_id
    ? (properties || []).find((property) => property.slug === pkg.property_id)?.label || pkg.property_id
    : null;

  async function refresh() {
    const { response, data } = await call(`/api/work-packages/${pkg.id}`, "GET");
    if (!response.ok) return;
    setPkg(data.package);
    setTransitions(data.transitions);
    setAttestations(data.attestations);
    setBaselines(data.baselines);
    setChanges(data.scopeChanges);
    setPlanningSummary(data.planningSummary ?? null);
    setDeletionEligibility(data.deletionEligibility ?? null);
    setEditForm(editFormFromPackage(data.package));
    setEditing(false);
    setTransitionTarget("");
    setTransitionCtx("");
    router.refresh();
  }

  async function onSaveEdit(event) {
    event.preventDefault();
    // Slice-7 confirmation-placement fix (R3): a save with no changes
    // must confirm truthfully — never claim data was saved when no
    // mutation occurred, and never PATCH a no-op. The client-detected
    // no-op (form deep-equals the persisted package) skips the request
    // entirely; the server no-op (only whitespace/date normalization
    // differs) is detected by comparing the normalized payload against
    // the normalized persisted values before sending.
    setError("");
    if (JSON.stringify(editForm) === JSON.stringify(editFormFromPackage(pkg))) {
      setEditNotice(`No changes to ${pkg.title} — nothing needed saving.`);
      setEditing(false);
      return;
    }
    // property_id always present in the patch: a chosen slug assigns, an
    // empty picker clears to null (server canonicalizes and validates).
    // planned_finish likewise: an empty date input serializes to null —
    // the raw "" must never reach the Postgres date column (D6).
    const payload = {
      ...editForm,
      // Project is free text (D3): blank clears to null, typed text is kept
      // verbatim after trimming. Independent of property_id.
      project_id: (editForm.project_id || "").trim() || null,
      planned_finish: editForm.planned_finish || null,
      property_id: editForm.property_id || null,
    };
    const normalizedPersisted = {
      ...editFormFromPackage(pkg),
      project_id: (pkg.project_id || "").trim() || null,
      planned_finish: pkg.planned_finish || null,
      property_id: pkg.property_id || null,
    };
    if (JSON.stringify(payload) === JSON.stringify(normalizedPersisted)) {
      setEditNotice(`${pkg.title} is up to date — no changes were needed.`);
      setEditing(false);
      return;
    }
    const { response } = await call(`/api/work-packages/${pkg.id}`, "PATCH", payload);
    if (response.ok) {
      // Name the title as just saved (the user may have renamed it).
      setEditNotice(`${editForm.title} saved.`);
      refresh();
    } else {
      // A failed save clears this action's own stale success (R2);
      // the error itself is shown by the edit form's error state.
      setEditNotice("");
    }
  }

  // Entering or abandoning the edit form starts from the persisted
  // package: unsaved changes are discarded and a stale error from a
  // previous failed save is cleared. A fresh failure sets a new error and
  // keeps the form open until the user retries or cancels.
  function onStartEdit() {
    setEditForm(editFormFromPackage(pkg));
    setError("");
    // A new edit clears this action's previous confirmation (R2).
    setEditNotice("");
    setEditing(true);
  }

  function onCancelEdit() {
    setEditForm(editFormFromPackage(pkg));
    setError("");
    setEditing(false);
  }

  // D9: only warn once the open edit actually differs from the package's
  // current values — opening Edit and immediately leaving with no typing
  // is not "unsaved work." onCancelEdit itself is a plain <button>, never
  // an <a>, so the guard's link-click intercept never sees it and Cancel
  // keeps discarding without a prompt, same as every other form here.
  const hasUnsavedEdit = editing
    && JSON.stringify(editForm) !== JSON.stringify(editFormFromPackage(pkg));
  useUnsavedChangesGuard(hasUnsavedEdit);

  // -- D7 delete ------------------------------------------------------------
  function openDeleteDialog() {
    setDeleteConfirmCode("");
    setDeleteError("");
    setDeleteOpen(true);
  }

  function closeDeleteDialog() {
    if (deleteBusyRef.current) return;
    setDeleteOpen(false);
    setDeleteConfirmCode("");
    setDeleteError("");
  }

  // Escape closes the dialog (never mid-delete); focus returns to the
  // Delete button when the dialog closes.
  useEffect(() => {
    if (!deleteOpen) return undefined;
    const trigger = deleteTriggerRef.current;
    function onKeyDown(event) {
      if (event.key === "Escape" && !deleteBusyRef.current) closeDeleteDialog();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      trigger?.focus();
    };
  }, [deleteOpen]);

  async function onConfirmDelete() {
    if (deleteBusyRef.current || deleteConfirmCode !== formatPackageCode(pkg.code)) return;
    setDeleteBusy(true);
    deleteBusyRef.current = true;
    setDeleteError("");
    try {
      const response = await fetch(pageQuery(`/api/work-packages/${pkg.id}`), {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          confirmCode: deleteConfirmCode,
          expectedVersion: pkg.version,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok) {
        // Leave only after the server confirmed the delete. Keep the
        // current scope (workspace + the package's true project) so
        // the list lands where the user was working, not on the
        // chooser, and carry the deleted package's code so the list
        // can show the visible success confirmation (FORGE rule:
        // every save/delete confirms in plain words, naming the
        // record, where the user is looking after the action).
        const back = new URLSearchParams(window.location.search);
        back.delete("tab");
        back.set("forgeProject", effectiveForgeProject);
        back.set("deleted", formatPackageCode(pkg.code));
        router.push(`/forge/work?${back.toString()}`);
        return;
      }
      if (response.status === 409) {
        // State changed under us (edit, dependency, status): close the
        // dialog and keep the package visible with the fresh
        // explanation. The response's blockers render immediately --
        // they are the server's mutation-time truth -- then refresh
        // reconciles the rest of the page. (Previously the blockers
        // only appeared if the refresh succeeded; a failed refresh
        // left a bare error with no reasons.)
        setDeleteOpen(false);
        setDeleteConfirmCode("");
        if (Array.isArray(data.blockers)) {
          setDeletionEligibility((prev) => (prev ? {
            ...prev, canDelete: false, blockers: data.blockers,
          } : prev));
        }
        await refresh();
        // The delete outcome is the message that matters here; a
        // refresh failure's generic page error ("Work package not
        // found") would only contradict it. The blockers above came
        // from the delete response itself when the refresh failed.
        setError("");
        setDeleteError(
          data.error || "This package changed and can't be deleted right now. The details above are up to date.",
        );
        return;
      }
      // FR2 (ChatGPT P2): never assert "was not deleted" without
      // proof. The server reconciles its own unknown outcomes; a
      // response with no error text is unconfirmed, not a safe retry.
      setDeleteError(data.error || "We couldn't confirm whether the package was deleted. Refresh the page to check before trying again.");
    } catch {
      // A network failure can land after the server committed the
      // delete, so reconcile before answering. FR3 (ChatGPT P2):
      // only the server's tombstone-backed deletion status
      // confirms -- a scoped GET 404s for a package that merely
      // moved to another project exactly as it does for a deleted
      // one, so 404 is never read as success here. "deleted" lands
      // on the list with the success confirmation; present/moved/
      // unconfirmed (and a failed status read) stay on the page
      // with the server's honest wording -- presence at a point in
      // time does not prove an in-flight delete rolled back.
      try {
        const { response: statusResponse, data: statusData } = await call(
          `/api/work-packages/${pkg.id}/deletion-status`, "GET",
        );
        if (statusResponse.ok && statusData?.status === "deleted") {
          const back = new URLSearchParams(window.location.search);
          back.delete("tab");
          back.set("forgeProject", effectiveForgeProject);
          back.set("deleted", formatPackageCode(pkg.code));
          router.push(`/forge/work?${back.toString()}`);
          return;
        }
        if (statusResponse.ok && statusData?.message) {
          setDeleteError(statusData.message);
          return;
        }
      } catch {
        // fall through to the unconfirmed wording below
      }
      setDeleteError("We couldn't confirm whether the package was deleted. Refresh the page to check before trying again.");
    } finally {
      setDeleteBusy(false);
      deleteBusyRef.current = false;
    }
  }

  async function onTransition() {
    if (!transitionTarget) return;
    const ctx = {};
    if (transitionCtx) {
      try {
        Object.assign(ctx, JSON.parse(transitionCtx));
      } catch {
        setError("Transition context must be valid JSON, e.g. {\"userConfirmedStart\": true}.");
        return;
      }
    }
    const { response } = await call(`/api/work-packages/${pkg.id}/transition`, "POST", { to: transitionTarget, ...ctx });
    if (response.ok) refresh();
  }

  async function onAttest(event) {
    event.preventDefault();
    const { response, data } = await call(`/api/work-packages/${pkg.id}/attestations`, "POST", attestation);
    if (response.ok) {
      setAttestations((prev) => [data.attestation, ...prev]);
      setAttestation({ gate: "", statement: "", notApplicable: false, naReason: "" });
    }
  }

  async function onFreeze() {
    setBaselineError("");
    setFreezeMessage("");
    // D1 follow-up: the box's example JSON is only a placeholder, never the
    // textarea's value, so an untouched form's value is "" -- JSON.parse("")
    // always throws, producing a confusing "must be valid JSON" message on a
    // form nobody actually typed anything invalid into. There is no stored
    // "current scope" anywhere on the package to pre-fill from (freezing IS
    // the act of defining the scope for the first time -- the backend's own
    // freezeScopeBaseline requires membership.length > 0), so a blank box is
    // treated as "nothing entered yet" and sent through as an empty array,
    // letting the server's own plain-words rule ("A baseline needs at least
    // one scope item.") be the message the user sees -- never the parse error.
    const trimmed = baselineItems.trim();
    let membership;
    if (trimmed === "") {
      membership = [];
    } else {
      try {
        membership = JSON.parse(trimmed);
      } catch {
        setBaselineError("Scope items must be valid JSON: an array of {key, description, quantity, unit}.");
        return;
      }
    }
    const { response, data } = await call(`/api/work-packages/${pkg.id}/scope`, "POST", { action: "freeze", membership });
    if (response.ok) {
      setBaselineItems("");
      // Awaited: refresh() must settle before this handler returns, so its
      // GET can never race the optimistic update and silently overwrite a
      // confirmed success with contradictory (e.g. stale) state. The
      // version number comes from the POST's own response, not from
      // whatever refresh() later finds, so the confirmation names the real
      // result even if a slow refresh is still in flight.
      await refresh();
      setFreezeMessage(`Froze baseline version ${data.baseline.version}.`);
      return;
    }
    // Keep this section's own errors scoped locally (D14) even when the
    // failure comes from the server rather than a client-side parse -- call()
    // already set the page-wide `error` state; move the message here instead.
    setError("");
    setBaselineError(data.error || "Unable to freeze the baseline.");
  }

  async function onPropose(event) {
    event.preventDefault();
    const current = baselines.length ? baselines[baselines.length - 1] : null;
    const { response } = await call(`/api/work-packages/${pkg.id}/scope`, "POST", {
      action: "propose", baselineVersion: current?.version, ...changeForm,
    });
    if (response.ok) {
      setChangeForm({ changeType: "addition", description: "" });
      refresh();
    }
  }

  // Approve opens the inline editor, pre-filled with the membership of
  // the baseline the change was proposed against (falling back to the
  // latest baseline when the row carries no version). The approver edits
  // that list — e.g. adds the labor-hours allowance the change describes
  // — and confirms; the edited list becomes the next frozen version.
  function onStartApprove(change) {
    // Fail-closed baseline resolution (fix round 1 review finding): the
    // latest-baseline fallback is only for a change row that carries no
    // baseline version. When the row names an explicit version that is
    // not in the loaded baselines, silently pre-filling from the latest
    // baseline would let the user confirm a membership the proposal was
    // never made against — so approval is blocked with a local error and
    // no editor is offered.
    setApproveError("");
    setDecideMessage("");
    setApproveBlocked(null);
    const version = change.baseline_version;
    if (version != null) {
      const target = baselines.find((b) => b.version === version);
      if (!target) {
        setApproveBlocked({ changeId: change.id, version });
        setDecidingChangeId(null);
        setApproveMembership("");
        return;
      }
      setDecidingChangeId(change.id);
      setApproveMembership(JSON.stringify(target.membership, null, 2));
      return;
    }
    const latest = baselines.length ? baselines[baselines.length - 1] : null;
    setDecidingChangeId(change.id);
    setApproveMembership(latest ? JSON.stringify(latest.membership, null, 2) : "");
  }

  function onCancelApprove() {
    setDecidingChangeId(null);
    setApproveMembership("");
    setApproveError("");
  }

  async function onConfirmApprove(changeId) {
    let newMembership;
    try {
      newMembership = JSON.parse(approveMembership.trim());
    } catch {
      setApproveError("New scope list must be valid JSON: an array of {key, description, quantity, unit}.");
      return;
    }
    if (!Array.isArray(newMembership) || newMembership.length === 0) {
      setApproveError("Approving a change requires the new scope list — it must be a non-empty array.");
      return;
    }
    const { response, data } = await call(`/api/work-packages/${pkg.id}/scope/${changeId}`, "POST", { approve: true, newMembership });
    if (response.ok) {
      setDecidingChangeId(null);
      setApproveMembership("");
      setApproveError("");
      // Awaited, like Freeze: refresh() must settle before this handler
      // returns, so the new baseline version in the confirmation comes
      // from the POST's own response and a slow refresh can never
      // overwrite the confirmed state with stale data.
      await refresh();
      setDecideMessage(`Approved — baseline version ${data.baseline?.version ?? "?"} is now frozen.`);
      return;
    }
    // Keep this section's own errors scoped locally (D14), same as
    // Freeze: call() already set the page-wide `error` state; move the
    // message here instead so it shows at the editor, not every tab.
    setError("");
    setApproveError(data.error || "Unable to approve the change.");
  }

  // Reject never needed the membership; it still goes straight through
  // with no editor, exactly as before.
  async function onReject(changeId) {
    setApproveBlocked(null);
    const { response } = await call(`/api/work-packages/${pkg.id}/scope/${changeId}`, "POST", { approve: false, newMembership: null });
    if (response.ok) refresh();
  }

  const isTerminal = pkg.status === WP_STATUS.VERIFIED_CLOSED || pkg.status === WP_STATUS.CANCELLED;

  // D7 follow-up: delete lives where the work happens, not buried in a
  // tab — the same body (guards, blocker reasons, trigger) is reused in
  // the Edit form (Overview) and the Activity tab's Danger zone, which
  // never render at once (Edit form shows only while not viewing Activity).
  const dangerZoneBody = deletionEligibility?.isOwner ? (
    <>
      <h2 className="text-sm font-semibold text-red-700">Danger zone</h2>
      <h3 className="mt-3 text-sm font-medium text-slate-900">Delete work package</h3>
      {deletionEligibility.error ? (
        <p className="mt-1 text-sm text-slate-600">
          We couldn&apos;t check whether this package can be deleted right now. Reload the
          page and try again.
        </p>
      ) : deletionEligibility.canDelete ? (
        <>
          <p className="mt-1 text-sm text-slate-600">
            This draft package has no budget, links, or history yet, so it can be
            deleted permanently. A short audit record of the deletion is kept.
          </p>
          <button
            ref={deleteTriggerRef}
            type="button"
            className={`${btn} mt-3 bg-red-600 text-white hover:bg-red-500`}
            onClick={openDeleteDialog}
          >
            Delete work package
          </button>
        </>
      ) : (
        <div className="mt-1 text-sm text-slate-600">
          <p>This package can&apos;t be deleted:</p>
          {deletionEligibility.status !== WP_STATUS.DRAFT && (
            <p className="mt-2">
              Only draft packages can be deleted — this package is{" "}
              <span className="font-medium">
                {deletionEligibility.status.replace(/_/g, " ")}
              </span>
              . If it is no longer needed, cancel it instead of deleting it.
            </p>
          )}
          {deletionEligibility.blockers.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {deletionEligibility.blockers.map((blocker) => (
                <li key={blocker.type}>
                  <span className="font-medium">{blocker.label}</span> ({blocker.count})
                  {" — "}
                  {blocker.action}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {!deleteOpen && deleteError && (
        <p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">
          {deleteError}
        </p>
      )}
    </>
  ) : null;

  return (
    <PackagePageProvider workspace={workspaceParam} forgeProject={effectiveForgeProject}>
    <div className="mt-6">
      <div id="package-dashboard" className="scroll-mt-4">
        <PackageDashboard
          packageId={pkg.id}
          pkg={pkg}
          planningSummary={planningSummary}
          refreshKey={costRefreshKey}
          ownerId={ownerId}
          onDrill={drillTo}
          projectLabel={projectLabel}
        />
      </div>
      {error && (
        <p role="alert" className="flex items-start justify-between gap-2 rounded-lg bg-red-50 p-3 text-sm text-red-700">
          <span>{error}</span>
          <button type="button" onClick={() => setError("")} aria-label="Dismiss" className="shrink-0 font-bold">×</button>
        </p>
      )}

      <div role="tablist" aria-label="Work package sections" className="sticky top-0 z-20 -mx-4 border-b border-slate-200 bg-white px-4">
        <div className="flex flex-wrap gap-1 py-2">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              onClick={() => switchTab(tab.id)}
              className={
                activeTab === tab.id
                  ? "rounded-lg bg-slate-900 px-3 py-1.5 text-sm font-medium text-white"
                  : "rounded-lg px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-100"
              }
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {activeTab === "overview" && (
        <div className="mt-6 space-y-6">
          <section className="rounded-lg border border-slate-200 bg-white p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Package</h2>
              {!isTerminal && !editing && (
                <button className={btnGhost} onClick={onStartEdit} disabled={busy}>Edit</button>
              )}
            </div>
            <FieldVerificationSummary packageId={pkg.id} onNavigate={() => { setFieldVerificationFilter(null); switchTab("field-verification"); }} />
            {editing ? (
              <form onSubmit={onSaveEdit} className="mt-4 space-y-4">
                <div>
                  <label className={label}>Title</label>
                  <input className={input} value={editForm.title} onChange={(e) => setEditForm({ ...editForm, title: e.target.value })} required />
                </div>
                <div>
                  <label className={label}>Scope description</label>
                  <textarea className={input} rows={3} value={editForm.description} onChange={(e) => setEditForm({ ...editForm, description: e.target.value })} />
                </div>
                <div>
                  <label className={label} htmlFor="edit_project_id">Project (optional)</label>
                  <input id="edit_project_id" className={input} value={editForm.project_id} onChange={(e) => setEditForm({ ...editForm, project_id: e.target.value })} />
                </div>
                <div>
                  <label className={label}>Planned finish</label>
                  <input type="date" className={input} value={editForm.planned_finish} onChange={(e) => setEditForm({ ...editForm, planned_finish: e.target.value })} />
                </div>
                <div>
                  <label className={label} htmlFor="edit_mode">Mode</label>
                  <select id="edit_mode" className={input} value={editForm.mode}
                    onChange={(e) => {
                      const nextMode = e.target.value;
                      setEditForm((prev) => ({
                        ...prev,
                        mode: nextMode,
                        // A package_type exclusive to the old mode would fail
                        // server-side validation on save (the merged candidate
                        // must have a type valid for its own mode) — reset to
                        // "other" only when the stored type isn't offered under
                        // the new mode; a type shared by both modes ("other")
                        // or already valid under the new mode is left alone.
                        package_type: WP_PACKAGE_TYPES_BY_MODE[nextMode].includes(prev.package_type)
                          ? prev.package_type
                          : "other",
                      }));
                    }}>
                    <option value="industrial">Industrial</option>
                    <option value="commercial">Commercial</option>
                  </select>
                  <p className="mt-1 text-xs text-slate-500">
                    Switches which optional fields this package shows (Unit/Area/System vs Property). If the
                    current Type isn&apos;t offered under the new mode, Type resets to Other — Unit/Area/System
                    and Property values themselves are never changed.
                  </p>
                </div>
                <div>
                  <label className={label} htmlFor="edit_package_type">Type</label>
                  <select id="edit_package_type" className={input} value={editForm.package_type}
                    onChange={(e) => setEditForm({ ...editForm, package_type: e.target.value })}>
                    {WP_PACKAGE_TYPES_BY_MODE[editForm.mode].map((t) => (
                      <option key={t} value={t}>{t.replace(/_/g, " ")}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={label} htmlFor="edit_planning_complexity">Planning complexity</label>
                  <select id="edit_planning_complexity" className={input} value={editForm.planning_complexity}
                    onChange={(e) => setEditForm({ ...editForm, planning_complexity: e.target.value })}>
                    {PLANNING_PROCESS_COMPLEXITIES.map((c) => (
                      <option key={c.key} value={c.key}>{c.label} — {c.standardMhrs} planning hours</option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-slate-500">
                    Scales the planning-process checklist hours (standard is 40 hours). It never changes
                    the checklist steps or their credit — only the hours shown per step.
                  </p>
                </div>
                {editForm.mode === "commercial" && (
                  <div>
                    <label className={label} htmlFor="edit_property_id">Property (optional)</label>
                    <select id="edit_property_id" className={input} value={editForm.property_id}
                      onChange={(e) => setEditForm({ ...editForm, property_id: e.target.value })}
                      disabled={properties === null && !propertiesError}>
                      <option value="">No property assigned</option>
                      {editForm.property_id && !(properties || []).some((property) => property.slug === editForm.property_id) && (
                        <option value={editForm.property_id}>{editForm.property_id} (current)</option>
                      )}
                      {(properties || []).map((property) => (
                        <option key={property.slug} value={property.slug}>{property.label}</option>
                      ))}
                    </select>
                    {properties === null && !propertiesError && (
                      <p className="mt-1 text-xs text-slate-500">Loading properties…</p>
                    )}
                    {propertiesError && (
                      <p className="mt-1 text-xs text-red-700">
                        Properties could not be loaded ({propertiesError}) — the current assignment is shown by its saved name below.
                      </p>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <button type="submit" className={btnPrimary} disabled={busy}>Save</button>
                  <button type="button" className={btnGhost} onClick={onCancelEdit} disabled={busy}>Cancel</button>
                  <ActionConfirmation message={editNotice} />
                </div>
              </form>
            ) : (
              <dl className="mt-4 grid gap-4 sm:grid-cols-3">
                <Field title="Title" value={pkg.title} />
                <Field title="Type" value={pkg.package_type?.replace(/_/g, " ")} />
                <Field title="Priority" value={pkg.priority} />
                <Field title="Project" value={pkg.project_id} />
                <Field title="Responsible party" value={pkg.responsible_party?.display_name} />
                <Field title="Mode" value={inferEffectiveMode(pkg).replace(/^./, (c) => c.toUpperCase())} />
                {inferEffectiveMode(pkg) === "commercial" ? (
                  <div>
                    <dt className="text-xs font-medium text-slate-500">Property</dt>
                    <dd className="mt-0.5 text-sm text-slate-900">
                      {pkg.property_id ? (
                        <Link
                          href={`/forge/rental?recordType=property&recordId=${encodeURIComponent(pkg.property_id)}&propertyId=${encodeURIComponent(pkg.property_id)}`}
                          className="font-medium text-blue-700 hover:underline"
                        >
                          {propertyLabel}
                        </Link>
                      ) : (
                        "No property assigned"
                      )}
                    </dd>
                  </div>
                ) : (
                  <Field title="Unit / Area / System" value={[pkg.unit, pkg.area, pkg.system].filter(Boolean).join(" / ") || null} />
                )}
                <Field title="Planned start" value={pkg.planned_start} />
                <Field title="Planned finish" value={pkg.planned_finish} />
                <Field title="Actual start" value={pkg.actual_start} />
                <Field title="Actual finish" value={pkg.actual_finish} />
                <Field title="Progress" value={pkg.percent_complete != null ? `${pkg.percent_complete}% (${pkg.progress_basis || "unknown basis"})` : "unknown"} />
                <Field
                  title="Planning progress"
                  value={
                    !planningSummary
                      ? "Unavailable — open the Planning Checklist tab"
                      : !planningSummary.progress.initialized
                        ? "Not started — open the Planning Checklist tab"
                        : planningSummary.progress.percentComplete === 100
                          ? "100% (all planning hours earned) — construction readiness not established"
                          : `${planningSummary.progress.percentComplete}% (${planningSummary.progress.earnedMhrs} of ${planningSummary.progress.totalMhrs} planning hours earned)`
                  }
                />
                <Field title="Planning complexity" value={complexityLabel(pkg.planning_complexity || "standard")} />
                <Field title="Equipment tag" value={pkg.equipment_tag} />
                <Field title="Work order ref" value={pkg.work_order_ref} />
              </dl>
            )}
            {/* Delete also lives here, not only on the Activity tab — it's
               part of editing the package, not a separate destination. */}
            {editing && dangerZoneBody && (
              <section aria-label="Danger zone" className="mt-6 rounded-lg border border-red-200 bg-white p-5">
                {dangerZoneBody}
              </section>
            )}
            {pkg.description && !editing && <p className="mt-4 text-sm text-slate-600">{pkg.description}</p>}
            {/* Slice-7 confirmation-placement fix (R1/R3): the Package
                Edit confirmation stays at this section's location
                after the edit form closes on save — rendered at the
                bottom of the Package section, directly below the
                read-only fields, which is where the Save button was:
                the section header sits a full form-height above the
                Save button on this long form, so a notice below the
                header would be off-screen after the user scrolled down
                to save. While editing it renders in the form footer
                instead. */}
            {!editing && (
              <div className="mt-4">
                <ActionConfirmation message={editNotice} />
              </div>
            )}
          </section>

          {/* PR B: the package -> FORGE project assignment. A separate,
             clearly-delimited block (not folded into the edit form) so
             the link can never ride along on a generic PATCH — it goes
             through the audited project-link RPC only. */}
          <WorkPackageProjectLink
            packageId={pkg.id}
            packageCode={pkg.code}
            currentForgeProjectId={pkg.forge_project_id || null}
            version={pkg.version}
            onLinked={(nextPackage) => {
              if (!nextPackage) return;
              setPkg(nextPackage);
              setEditForm(editFormFromPackage(nextPackage));
            }}
          />

          <section className="rounded-lg border border-slate-200 bg-white p-5">
            <h2 className="text-sm font-semibold text-slate-900">Lifecycle</h2>
            <p className="mt-1 text-sm text-slate-600">
              Current status: <span className="font-semibold">{pkg.status.replace(/_/g, " ")}</span>
            </p>
            {pkg.blocked_reason && (
              <p className="mt-2 text-sm text-red-700">Blocked: {pkg.blocked_reason}</p>
            )}
            {/* Slice A: read-only cancellation record, directly under the
               current status — when and by whom it was cancelled, from
               where, and the full reason. No edit controls, no delete
               affordance; the Danger zone below is untouched. */}
            {pkg.status === WP_STATUS.CANCELLED && (
              <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-600">
                <p className="font-medium text-slate-900">Cancellation</p>
                <p className="mt-1">
                  Canceled{cancellation?.at ? ` on ${formatServerInstant(cancellation.at)}` : ""} · by {cancellationActorLabel(cancellation?.actor ?? null, pkg.owner_id)}
                </p>
                {cancellation?.from_status && (
                  <p className="mt-1">From {cancellation.from_status.replace(/_/g, " ")} → Cancelled</p>
                )}
                <p className="mt-1">Reason: {cancellation?.reason ? cancellation.reason : "No reason recorded"}</p>
              </div>
            )}
            {allowed.length > 0 ? (
              <div className="mt-4 space-y-3">
                <div className="flex flex-wrap gap-2">
                  {allowed.map((to) => (
                    <button
                      key={to}
                      className={transitionTarget === to ? btnPrimary : btnGhost}
                      onClick={() => setTransitionTarget(transitionTarget === to ? "" : to)}
                      disabled={busy}
                    >
                      {to.replace(/_/g, " ")}
                    </button>
                  ))}
                </div>
                {target?.requires && (
                  <p className="text-xs text-slate-500">
                    Requires: {target.requires.join(", ")}
                  </p>
                )}
                {transitionTarget && (
                  <div className="flex gap-2">
                    <input
                      className={input}
                      placeholder='Context as JSON, e.g. {"userConfirmedStart": true}. Gates, verifier identity, and reopen/override authority are derived server-side.'
                      value={transitionCtx}
                      onChange={(e) => setTransitionCtx(e.target.value)}
                    />
                    <button className={btnPrimary} onClick={onTransition} disabled={busy}>
                      {busy ? "…" : "Confirm"}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <p className="mt-2 text-sm text-slate-500">Terminal state — no further transitions.</p>
            )}
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-5">
            <h2 className="text-sm font-semibold text-slate-900">Readiness attestations</h2>
            <p className="mt-1 text-xs text-slate-500">
              Human attestations feed the Readiness Review → Ready interim rule (Rung 1).
            </p>
            <form onSubmit={onAttest} className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
              <div>
                <label className={label}>Gate</label>
                <select className={`${input} sm:w-44`} value={attestation.gate} onChange={(e) => setAttestation({ ...attestation, gate: e.target.value })} required>
                  <option value="">Gate…</option>
                  {defaultGatesFor(pkg.package_type).map((g) => (
                    <option key={g} value={g}>{GATE_LABELS[g] || g}</option>
                  ))}
                </select>
              </div>
              <div className="flex-1">
                <label className={label}>Statement</label>
                <input className={input} placeholder="Statement" value={attestation.statement} onChange={(e) => setAttestation({ ...attestation, statement: e.target.value })} required />
              </div>
              <label className="flex items-center gap-1 text-xs text-slate-600">
                <input type="checkbox" checked={!!attestation.notApplicable} onChange={(e) => setAttestation({ ...attestation, notApplicable: e.target.checked })} />
                N/A
              </label>
              {attestation.notApplicable && (
                <div className="flex-1">
                  <label className={label}>N/A reason</label>
                  <input className={input} placeholder="Why not applicable" value={attestation.naReason || ""} onChange={(e) => setAttestation({ ...attestation, naReason: e.target.value })} required />
                </div>
              )}
              <button type="submit" className={btnPrimary} disabled={busy}>Attest</button>
            </form>
            {attestations.length > 0 && (
              <ul className="mt-3 space-y-1 text-xs text-slate-500">
                {attestations.map((a) => (
                  <li key={a.id}>
                    {new Date(a.at).toLocaleString()} — <span className="font-medium">{GATE_LABELS[a.gate] || a.gate}</span>
                    {a.not_applicable ? " (N/A)" : ""} — {a.statement}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-5">
            <h2 className="text-sm font-semibold text-slate-900">Scope baseline</h2>
            {freezeMessage && <p className="mt-2 rounded-lg bg-green-50 p-2 text-xs text-green-700">{freezeMessage}</p>}
            {decideMessage && <p className="mt-2 rounded-lg bg-green-50 p-2 text-xs text-green-700">{decideMessage}</p>}
            {baselines.length === 0 ? (
              <div className="mt-3">
                <p className="text-xs text-slate-500">No frozen baseline yet. Freeze an immutable version:</p>
                <textarea className={`${input} mt-2`} rows={4}
                  placeholder='[{"key": "BUNDLE-01", "description": "Pull bundle", "quantity": 1, "unit": "each"}]'
                  value={baselineItems} onChange={(e) => { setBaselineItems(e.target.value); setBaselineError(""); }} />
                {baselineError && (
                  <p role="alert" className="mt-2 flex items-start justify-between gap-2 rounded-lg bg-red-50 p-3 text-sm text-red-700">
                    <span>{baselineError}</span>
                    <button type="button" onClick={() => setBaselineError("")} aria-label="Dismiss" className="shrink-0 font-bold">×</button>
                  </p>
                )}
                <button className={`${btnPrimary} mt-2`} onClick={onFreeze} disabled={busy}>Freeze baseline</button>
              </div>
            ) : (
              <div className="mt-3 space-y-3">
                {baselines.map((b) => (
                  <div key={b.id} className="rounded border border-slate-100 p-3 text-xs text-slate-600">
                    <span className="font-semibold">Version {b.version}</span> — frozen {new Date(b.frozen_at).toLocaleString()} — {b.membership.length} items
                    <span className="ml-2 font-mono text-slate-400">{b.membership_hash}</span>
                    {b.supersedes_id && <span className="ml-2 text-slate-400">supersedes v{b.version - 1}</span>}
                  </div>
                ))}
                <form onSubmit={onPropose} className="mt-2 space-y-2 border-t border-slate-100 pt-3">
                  <p className="text-xs font-medium text-slate-600">Propose a post-freeze change</p>
                  <select className={input} value={changeForm.changeType} onChange={(e) => setChangeForm({ ...changeForm, changeType: e.target.value })}>
                    {["addition", "removal", "substitution"].map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                  <textarea className={input} rows={2} placeholder="Describe the change" value={changeForm.description}
                    onChange={(e) => setChangeForm({ ...changeForm, description: e.target.value })} required />
                  <button type="submit" className={btnGhost} disabled={busy}>Propose change</button>
                </form>
                {changes.length > 0 && (
                  <ul className="space-y-2">
                    {changes.map((c) => (
                      <li key={c.id} className="rounded border border-slate-100 p-2 text-xs">
                        <div className="flex items-center justify-between">
                          <span><span className="font-medium">{c.change_type}</span> — {c.description} — {c.status}</span>
                          {c.status === "proposed" && (
                            <span className="flex gap-1">
                              <button className={btnGhost} onClick={() => onStartApprove(c)} disabled={busy}>Approve</button>
                              <button className={btnGhost} onClick={() => onReject(c.id)} disabled={busy}>Reject</button>
                            </span>
                          )}
                        </div>
                        {approveBlocked?.changeId === c.id && (
                          <p role="alert" className="mt-2 flex items-start justify-between gap-2 rounded-lg bg-red-50 p-3 text-sm text-red-700">
                            <span>Cannot approve this change: it was proposed against baseline version {approveBlocked.version}, which is not in the loaded baselines. Approval is blocked rather than using a newer baseline — reload the page, and if the version is still missing, ask an administrator to check the baseline records.</span>
                            <button type="button" onClick={() => setApproveBlocked(null)} aria-label="Dismiss" className="shrink-0 font-bold">×</button>
                          </p>
                        )}
                        {decidingChangeId === c.id && (
                          <div className="mt-2 space-y-2 border-t border-slate-100 pt-2">
                            <p className="text-xs text-slate-600">Edit the full scope list below — approving freezes it as the next baseline version.</p>
                            <textarea className={input} rows={6} aria-label="New scope list" value={approveMembership}
                              onChange={(e) => { setApproveMembership(e.target.value); setApproveError(""); }} />
                            {approveError && (
                              <p role="alert" className="mt-2 flex items-start justify-between gap-2 rounded-lg bg-red-50 p-3 text-sm text-red-700">
                                <span>{approveError}</span>
                                <button type="button" onClick={() => setApproveError("")} aria-label="Dismiss" className="shrink-0 font-bold">×</button>
                              </p>
                            )}
                            <div className="flex gap-1">
                              <button className={btnPrimary} onClick={() => onConfirmApprove(c.id)} disabled={busy}>Confirm approval</button>
                              <button className={btnGhost} onClick={onCancelApprove} disabled={busy}>Cancel</button>
                            </div>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>

          <WorkPackageLinks
            packageId={pkg.id}
            initialLinks={initialLinks}
            onLinksChanged={() => setCostRefreshKey((key) => key + 1)}
          />
        </div>
      )}

      {activeTab === "steps" && (
        <div className="mt-6 space-y-6">
          <WorkPackageSteps
            packageId={pkg.id}
            onChanged={() => setCostRefreshKey((key) => key + 1)}
            onViewVerifications={navigateToFieldVerification}
            craftFilter={craftFilter}
            onClearCraftFilter={clearFocus}
            onBackToDashboard={backToDashboard}
          />
          <WorkPackageManpowerCurve packageId={pkg.id} />
          <WorkPackageCraftAssignments packageId={pkg.id} />
        </div>
      )}

      {activeTab === "planning" && (
        <div className="mt-6 space-y-6">
          <WorkPackagePlanningProcess packageId={pkg.id} />
        </div>
      )}

      {activeTab === "milestones" && (
        <div className="mt-6 space-y-6">
          <WorkPackageMilestones packageId={pkg.id} />
        </div>
      )}

      {activeTab === "permits" && (
        <div className="mt-6 space-y-6">
          <WorkPackagePermitAnnotations packageId={pkg.id} scope="package" />
        </div>
      )}

      {activeTab === "redlines" && (
        <div className="mt-6 space-y-6">
          <WorkPackageDrawingReadiness packageId={pkg.id} onNavigateToTab={(tab) => switchTab(tab)} onNavigateToIntake={navigateToIntake} />
        </div>
      )}

      {activeTab === "budget" && (
        <div className="mt-6 space-y-6">
          <WorkPackageBudgetPanel
            packageId={pkg.id}
            isTerminal={isTerminal}
            refreshKey={costRefreshKey}
            onNavigateToLinks={navigateToLinks}
          />
          <WorkPackageChangeOrders
            packageId={pkg.id}
            refreshKey={costRefreshKey}
            onChanged={() => setCostRefreshKey((key) => key + 1)}
            focus={changeOrdersFocus}
            onClearFocus={clearFocus}
            onBackToDashboard={backToDashboard}
            highlightCategory={budgetHighlight}
            onClearHighlight={clearFocus}
          />
        </div>
      )}

      {activeTab === "busts" && (
        <div className="mt-6 space-y-6">
          <WorkPackageBusts packageId={pkg.id} />
        </div>
      )}

      {activeTab === "field-verification" && (
        <div className="mt-6 space-y-6">
          <WorkPackageFieldVerification packageId={pkg.id} initialFilter={fieldVerificationFilter} />
        </div>
      )}

      {activeTab === "documents" && (
        <div className="mt-6 space-y-6">
          <WorkPackageDocuments packageId={pkg.id} initialLinks={initialLinks} onNavigateToTab={(tab) => switchTab(tab)}
            initialDrawing={pendingIntakeDrawing} onIntakeDrawingConsumed={() => setPendingIntakeDrawing(null)} />
        </div>
      )}

      {activeTab === "activity" && (
        <div className="mt-6 space-y-6">
          {/* D20: this tab previously showed only the Danger zone, with no
             activity or audit history at all despite the tab's own name.
             The status-transition history already existed (it used to
             render under Overview -> Lifecycle) — moved here since it is
             this package's real, already-tracked activity trail. A fuller
             field-level audit log (every edit, link, attestation) is a
             larger follow-up, recorded in KNOWN_GAPS.md, not attempted in
             this fix. */}
          <section className="rounded-lg border border-slate-200 bg-white p-5">
            <h2 className="text-sm font-semibold text-slate-900">Status history</h2>
            {transitions.length > 0 ? (
              <ul className="mt-3 space-y-1 text-xs text-slate-500">
                {transitions.map((t) => (
                  <li key={t.id}>
                    {new Date(t.at).toLocaleString()} — {t.from_status} → {t.to_status}
                    {t.reason ? ` — ${t.reason}` : ""}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-sm text-slate-500">No status changes recorded yet.</p>
            )}
          </section>

          {dangerZoneBody && (
            <section aria-label="Danger zone" className="rounded-lg border border-red-200 bg-white p-5">
              {dangerZoneBody}
            </section>
          )}
        </div>
      )}

      {deleteOpen && deletionEligibility?.isOwner && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeDeleteDialog();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-package-title"
            className="w-full max-w-md rounded-lg bg-white p-5 shadow-xl"
          >
            <h2 id="delete-package-title" className="text-base font-semibold text-slate-900">
              Delete work package
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              Delete <span className="font-mono font-medium">{formatPackageCode(pkg.code)}</span> — {pkg.title}?
              This permanently deletes the draft package. A short audit record (code,
              title, who deleted it, and when) is kept. This can&apos;t be undone.
            </p>
            <div className="mt-4">
              <label className={label} htmlFor="delete_confirm_code">
                Type the package code ({formatPackageCode(pkg.code)}) to confirm
              </label>
              <input
                id="delete_confirm_code"
                className={input}
                value={deleteConfirmCode}
                onChange={(event) => setDeleteConfirmCode(event.target.value)}
                disabled={deleteBusy}
                autoComplete="off"
              />
            </div>
            {deleteError && (
              <p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">
                {deleteError}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                className={btnGhost}
                onClick={closeDeleteDialog}
                disabled={deleteBusy}
                autoFocus
              >
                Cancel
              </button>
              <button
                type="button"
                className={`${btn} bg-red-600 text-white hover:bg-red-500`}
                onClick={onConfirmDelete}
                disabled={deleteBusy || deleteConfirmCode !== formatPackageCode(pkg.code)}
              >
                {deleteBusy ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    </PackagePageProvider>
  );
}
