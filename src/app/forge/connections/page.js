"use client";

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { ForgeConnectionDashboardApplication } from "@/application/connection";
import ForgeDashboardCard from "@/components/forge/ForgeDashboardCard";
// Two Financial-only connect paths side by side: Stripe Financial
// Connections and Plaid. Plaid is FORGE Financial only -- it never touches
// Rental Manager or Stripe payments (Jason, Dec 27).
import StripeFinancialConnectionsButton from "@/components/forge/StripeFinancialConnectionsButton";
import PlaidConnectButton from "@/components/forge/PlaidConnectButton";
import ForgeRecentActivity from "@/components/forge/ForgeRecentActivity";
import ForgeSystemStatus from "@/components/forge/ForgeSystemStatus";
import ConnectionExecutionResultCard from "@/components/forge/ConnectionExecutionResultCard";
import ReconcileDuplicatesPanel from "@/components/forge/ReconcileDuplicatesPanel";
import ReconcileTransfersPanel from "@/components/forge/ReconcileTransfersPanel";
import RecurringPaymentsPanel from "@/components/forge/RecurringPaymentsPanel";
import ScreenHeadlineNumber, { describeDecisionBacklog } from "@/components/forge/ScreenHeadlineNumber";
import { forgeTheme } from "@/components/forge/theme";

// "Last imported 2h ago · Sep 18, 2026 10:42 PM" -- absolute time in the
// user's timezone so an import is unambiguous across daylight-saving
// boundaries and travel.
function formatRelativeTime(diffMs) {
  if (diffMs < 0) {
    return "just now";
  }

  const minutes = Math.floor(diffMs / 60000);

  if (minutes < 1) {
    return "just now";
  }

  if (minutes < 60) {
    return `${minutes}m ago`;
  }

  const hours = Math.floor(minutes / 60);

  if (hours < 24) {
    return `${hours}h ago`;
  }

  const days = Math.floor(hours / 24);

  if (days < 30) {
    return `${days}d ago`;
  }

  const months = Math.floor(days / 30);

  if (months < 12) {
    return `${months}mo ago`;
  }

  return `${Math.floor(months / 12)}y ago`;
}

function formatLastImportedAt(iso) {
  const date = new Date(iso);

  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const absolute = date.toLocaleString("en-US", {
    timeZone: "America/Chicago",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  return `${formatRelativeTime(Date.now() - date.getTime())} · ${absolute}`;
}

// Loads the connection dashboard view model through the application layer.
// A failed load throws so the shared hook keeps the last good view model on
// screen; the error banner below only shows when nothing is cached yet.
async function fetchDashboardViewModel() {
  const model = await ForgeConnectionDashboardApplication.load();
  if (model.loadState === "error") {
    throw new Error(model.error || "Connection dashboard failed to load.");
  }
  return model;
}

export default function ConnectionPage() {
  // Dashboard view model: stale-while-revalidate. The previous dashboard
  // stays on screen while a refresh (e.g. after an operation) is in flight.
  const {
    data,
    error: loadError,
    isLoading,
    isRefreshing,
    refresh,
  } = useStaleWhileRevalidate("connections:dashboard", fetchDashboardViewModel, { ttlMs: 60_000 });
  const viewModel = data ?? ForgeConnectionDashboardApplication.buildLoadingModel();
  const dashboardError = loadError || viewModel.error;

  const [executionResult, setExecutionResult] =
    useState(null);

  const [isExecuting, setIsExecuting] =
    useState(false);

  // The screen's one number: "How many transactions still need a decision?"
  // Reported up by ReconcileTransfersPanel from the data it already fetches --
  // no second query. Null until the panel reports: the header shows a dash,
  // never a fabricated zero.
  const [decisionBacklogCount, setDecisionBacklogCount] = useState(null);
  const decisionBacklog = describeDecisionBacklog(decisionBacklogCount);


  async function executeConnectionOperation(card) {
    setIsExecuting(true);

    try {
      const response =
        await fetch("/api/connection/operations", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operation: card.action,
            connectionId: card.connectionId,
          }),
        });

      const payload =
        await response.json();

      if (!payload.success) {
        throw new Error(
          payload.error ||
            "Operation failed.",
        );
      }

      setExecutionResult(
        payload.data,
      );

      await refresh();
    } finally {
      setIsExecuting(false);
    }
  }

  const {
    loadState,
    summary,
    connections,
    statusItems,
    activities,
    metadata,
    health,
    recommendations,
    intelligence,
    workflow,
  } = viewModel;

  const workflowStages =
    workflow?.stages || [];

  const workflowCards =
    workflow?.cards || [];

  const executionReadiness =
    workflow?.executionReadiness || null;

  return (
    <div className={forgeTheme.page}>
      <main className="mx-auto min-h-screen max-w-[1600px] space-y-6 p-4 lg:p-8">
        <section className="rounded-[2rem] border border-slate-200 bg-white p-6 shadow-sm lg:p-8 dark:bg-slate-900 dark:border-slate-800">
          <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
            <div>
              <div className={forgeTheme.labelSmall}>FORGE Connection Command</div>
              <h1 className="mt-3 text-4xl font-black tracking-tight text-slate-950 dark:text-slate-50">
                Connection Platform Dashboard
              </h1>
              <p className="mt-3 max-w-3xl text-slate-600 dark:text-slate-300">
                Monitor authenticated financial connections, institution references,
                provider capabilities, and import readiness.
              </p>
            </div>

            <div className="flex flex-col gap-4 lg:items-end">
              <ScreenHeadlineNumber
                value={decisionBacklog.value}
                label="Need a decision"
                caption={decisionBacklog.caption}
                href={decisionBacklog.loaded && decisionBacklogCount > 0 ? "/forge/inbox" : null}
                testId="connections-headline-number"
              />

              <div className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4 dark:bg-amber-950/30">
                <div className="text-xs font-black uppercase tracking-wide text-amber-700 dark:text-amber-400">
                  Platform State
                </div>
                <div className="mt-1 text-2xl font-black text-amber-950 dark:text-amber-200">
                  {health?.overall ||
                    loadState}
                </div>
                <div className="mt-1 max-w-xs text-sm text-amber-800 dark:text-amber-300">
                  {health
                    ? `Health score ${health.score}. ${health.issueCount} issues and ${health.warningCount} warnings.`
                    : "Loading connection platform status."}
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="grid gap-6 xl:grid-cols-[0.75fr_1.25fr]">
          <div className="space-y-6">
            <StripeFinancialConnectionsButton />
            <PlaidConnectButton />
          </div>

          <div className="rounded-[2rem] border border-slate-200 bg-white p-6 shadow-sm dark:bg-slate-900 dark:border-slate-800">
            <div className={forgeTheme.labelSmall}>
              What Happens Next
            </div>
            <h2 className="mt-2 text-2xl font-black text-slate-950 dark:text-slate-50">
              From secure connection to financial insight
            </h2>
            <p className="mt-3 text-sm text-slate-600 dark:text-slate-300">
              After you authorize an institution through Stripe Financial
              Connections or Plaid, FORGE prepares the connection for
              financial import and review.
            </p>

            <div className="mt-6 space-y-3">
              {[
                "Secure connection established",
                "Authorized accounts discovered",
                "Financial import becomes available",
                "Imported transactions are ready for review",
                "FORGE dashboards begin using authorized financial data",
              ].map((step, index) => (
                <div
                  key={step}
                  className="flex items-start gap-3 rounded-2xl border border-slate-200 bg-slate-50 p-4 dark:bg-slate-800/60 dark:border-slate-800"
                >
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-950 text-xs font-black text-white">
                    {index + 1}
                  </div>
                  <div className="pt-1 text-sm font-bold text-slate-800 dark:text-slate-200">
                    {step}
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-5 rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-950 dark:border-emerald-800/40 dark:bg-emerald-950/30 dark:text-emerald-300">
              Once authorization completes, this dashboard refreshes
              automatically and displays the connected institution and import
              readiness.
            </div>
          </div>
        </section>

        {dashboardError ? (
          <section className="rounded-3xl border border-red-200 bg-red-50 p-6 dark:border-red-800/50 dark:bg-red-950/30">
            <div className="text-xs font-black uppercase tracking-wide text-red-700 dark:text-red-400">
              Connection Dashboard Error
            </div>
            <div className="mt-2 text-lg font-bold text-red-950 dark:text-red-300">
              {dashboardError instanceof Error
                ? dashboardError.message
                : String(dashboardError)}
            </div>
            <button
              type="button"
              onClick={refresh}
              className="mt-4 rounded-xl border border-red-400 px-4 py-2 text-sm font-bold text-red-800 transition hover:bg-red-100 dark:border-red-700 dark:text-red-300 dark:hover:bg-red-900/40"
            >
              Retry
            </button>
          </section>
        ) : null}
        {isRefreshing ? (
          <p className="text-xs font-bold text-slate-400">Updating…</p>
        ) : null}

        <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
          <ForgeDashboardCard
            label="Connections"
            value={
              summary?.totalConnections ??
              connections.length
            }
            detail="Active authenticated provider connections"
          />
          <ForgeDashboardCard
            label="Healthy"
            value={
              summary?.healthyConnections ??
              0
            }
            detail="Connections operating normally"
          />
          <ForgeDashboardCard
            label="Ready for Import"
            value={
              summary?.readyForImportConnections ??
              0
            }
            detail="Connections available for financial import"
          />
          <ForgeDashboardCard
            label="Needs Attention"
            value={
              summary?.requiringAttentionConnections ??
              0
            }
            detail="Connections requiring user action"
          />
          <ForgeDashboardCard
            label="Retired / Disconnected"
            value={
              summary?.retiredConnections ??
              0
            }
            detail="Historical connections, no longer active"
          />
        </section>

        <section className="grid gap-6 xl:grid-cols-[0.7fr_1.3fr]">
          <div className="rounded-[2rem] border border-slate-200 bg-white p-6 shadow-sm dark:bg-slate-900 dark:border-slate-800">
            <div className={forgeTheme.labelSmall}>
              Execution Readiness
            </div>
            <h2 className="mt-2 text-2xl font-black text-slate-950 dark:text-slate-50">
              Deterministic Workflow
            </h2>

            <div className="mt-6 rounded-2xl border border-slate-200 bg-slate-50 p-5 dark:bg-slate-800/60 dark:border-slate-800">
              <div className="text-xs font-black uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Workflow State
              </div>
              <div className="mt-2 text-3xl font-black text-slate-950 dark:text-slate-50">
                {executionReadiness?.status ||
                  "loading"}
              </div>
              <div className="mt-3 text-sm text-slate-600 dark:text-slate-300">
                {executionReadiness
                  ? `${executionReadiness.readyOperations} of ${executionReadiness.totalOperations} operations are ready.`
                  : "Preparing the connection operations workflow."}
              </div>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-3">
              <div className="rounded-2xl border border-slate-200 p-4 dark:border-slate-800">
                <div className="text-xs font-black uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Ready
                </div>
                <div className="mt-1 text-2xl font-black text-slate-950 dark:text-slate-50">
                  {executionReadiness?.readyOperations ??
                    0}
                </div>
              </div>

              <div className="rounded-2xl border border-slate-200 p-4 dark:border-slate-800">
                <div className="text-xs font-black uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Blocked
                </div>
                <div className="mt-1 text-2xl font-black text-slate-950 dark:text-slate-50">
                  {executionReadiness?.blockedOperations ??
                    0}
                </div>
              </div>
            </div>

            <div className="mt-4 text-xs text-slate-500 dark:text-slate-400">
              Read-only:{" "}
              {workflow?.metadata?.readOnly
                ? "yes"
                : "no"}
              {" · "}
              Deterministic:{" "}
              {workflow?.metadata?.deterministic
                ? "yes"
                : "no"}
            </div>
          </div>

          <div className="rounded-[2rem] border border-slate-200 bg-white p-6 shadow-sm dark:bg-slate-900 dark:border-slate-800">
            <div className={forgeTheme.labelSmall}>
              Workflow Stages
            </div>
            <h2 className="mt-2 text-2xl font-black text-slate-950 dark:text-slate-50">
              Connection Operations Pipeline
            </h2>

            <div className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {workflowStages.map((stage) => (
                <article
                  key={stage.id}
                  className="rounded-2xl border border-slate-200 p-5 dark:border-slate-800"
                >
                  <div className="text-xs font-black uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    {stage.status}
                  </div>
                  <h3 className="mt-2 text-lg font-black text-slate-950 dark:text-slate-50">
                    {stage.label}
                  </h3>
                  <div className="mt-3 text-3xl font-black text-slate-950 dark:text-slate-50">
                    {stage.operationCount}
                  </div>
                  <div className="mt-1 text-sm text-slate-600 dark:text-slate-300">
                    Operations
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="rounded-[2rem] border border-slate-200 bg-white p-6 shadow-sm dark:bg-slate-900 dark:border-slate-800">
          <div className={forgeTheme.labelSmall}>
            Priority Actions
          </div>
          <div className="flex flex-col justify-between gap-3 md:flex-row md:items-end">
            <div>
              <h2 className="mt-2 text-2xl font-black text-slate-950 dark:text-slate-50">
                Connection Operation Queue
              </h2>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
                Prioritized, deterministic next steps generated from connection health and import readiness.
              </p>
            </div>

            <div className="text-sm font-bold text-slate-600 dark:text-slate-300">
              {recommendations?.length || 0} recommendations
            </div>
          </div>

          <div className="mt-6 space-y-4">
            {workflowCards.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 p-6 text-sm text-slate-600 dark:text-slate-300 dark:border-slate-700">
                No connection operations are currently queued.
              </div>
            ) : (
              workflowCards.map((card, index) => (
                <article
                  key={card.id}
                  className="rounded-2xl border border-slate-200 p-5 dark:border-slate-800"
                >
                  <div className="flex flex-col justify-between gap-4 md:flex-row md:items-start">
                    <div>
                      <div className="text-xs font-black uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        Priority {index + 1} · {card.priority} · {card.stage}
                      </div>
                      <h3 className="mt-2 text-xl font-black text-slate-950 dark:text-slate-50">
                        {card.title}
                      </h3>
                      <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
                        {card.detail}
                      </p>
                      {card.connectionId ? (
                        <div className="mt-3 text-xs font-bold text-slate-500 dark:text-slate-400">
                          Connection: {card.connectionId}
                        </div>
                      ) : null}
                    </div>

                    <div className="rounded-xl bg-slate-100 px-4 py-3 text-sm font-bold text-slate-800 dark:bg-slate-800/60 dark:text-slate-200">
                      {card.readiness}
                    </div>

                    <button
                      type="button"
                      disabled={
                        isExecuting ||
                        !card.connectionId
                      }
                      onClick={() =>
                        executeConnectionOperation(card)
                      }
                      className="rounded-xl bg-slate-950 px-4 py-3 text-sm font-black text-white disabled:opacity-50 dark:bg-amber-400 dark:text-slate-950"
                    >
                      {isExecuting
                        ? "Executing..."
                        : "Execute"}
                    </button>
                  </div>
                </article>
              ))
            )}
          </div>

          {intelligence ? (
            <div className="mt-6 grid gap-3 md:grid-cols-3">
              <div className="rounded-2xl bg-slate-50 p-4 text-sm text-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
                Ready connections:{" "}
                <strong>
                  {intelligence.readyConnectionIds?.length ||
                    0}
                </strong>
              </div>
              <div className="rounded-2xl bg-slate-50 p-4 text-sm text-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
                Attention connections:{" "}
                <strong>
                  {intelligence.attentionConnectionIds?.length ||
                    0}
                </strong>
              </div>
              <div className="rounded-2xl bg-slate-50 p-4 text-sm text-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
                Degraded connections:{" "}
                <strong>
                  {intelligence.degradedConnectionIds?.length ||
                    0}
                </strong>
              </div>
            </div>
          ) : null}

          {executionResult?.intelligence ? (
            <div className="mt-6">
              <ConnectionExecutionResultCard
                execution={
                  executionResult.intelligence
                }
              />
            </div>
          ) : null}
        </section>

        <section className="grid gap-6 xl:grid-cols-[1.35fr_0.65fr]">
          <div className="rounded-[2rem] border border-slate-200 bg-white p-6 shadow-sm dark:bg-slate-900 dark:border-slate-800">
            <div className={forgeTheme.labelSmall}>Connection Inventory</div>
            <h2 className="mt-2 text-2xl font-black text-slate-950 dark:text-slate-50">
              Authenticated Connections
            </h2>

            <div className="mt-6 space-y-4">
              {connections.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-300 p-6 text-sm text-slate-600 dark:text-slate-300 dark:border-slate-700">
                  No connection records are available yet.
                </div>
              ) : (
                connections.map((connection, index) => (
                  <article
                    key={connection.id || `${connection.provider}-${index}`}
                    className="rounded-2xl border border-slate-200 p-5 dark:border-slate-800"
                  >
                    <div className="flex flex-col justify-between gap-4 md:flex-row md:items-start">
                      <div>
                        <div className="text-xs font-black uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          {connection.provider || "Connection Provider"}
                        </div>
                        <h3 className="mt-1 text-xl font-black text-slate-950 dark:text-slate-50">
                          {connection.institution?.name ||
                            connection.institutionName ||
                            "Financial Institution"}
                        </h3>
                        <div className="mt-2 text-sm text-slate-600 dark:text-slate-300">
                          Status: {connection.status || "unknown"}
                        </div>
                        {connection.lastImportedAt ? (
                          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                            Last imported{" "}
                            {formatLastImportedAt(
                              connection.lastImportedAt,
                            ) || "unknown"}
                          </div>
                        ) : (
                          <div className="mt-1 text-xs italic text-slate-400 dark:text-slate-500">
                            Never imported
                          </div>
                        )}
                      </div>

                      <div className="flex flex-col items-end gap-2">
                        <div className="rounded-xl bg-slate-100 px-4 py-3 text-sm font-bold text-slate-800 dark:bg-slate-800/60 dark:text-slate-200">
                          {connection.readyForImport
                            ? "Ready for import"
                            : "Import not ready"}
                        </div>
                        {connection.readyForImport &&
                        connection.id ? (
                          <button
                            type="button"
                            disabled={isExecuting}
                            onClick={() =>
                              executeConnectionOperation({
                                action:
                                  "import-transactions",
                                connectionId:
                                  connection.id,
                              })
                            }
                            className="rounded-xl bg-slate-950 px-4 py-2 text-sm font-black text-white disabled:opacity-50 dark:bg-amber-400 dark:text-slate-950"
                          >
                            {isExecuting
                              ? "Importing..."
                              : "Import now"}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </article>
                ))
              )}
            </div>
          </div>

          <ForgeSystemStatus
            title="Connection Platform Status"
            items={statusItems}
          />
        </section>

        <ForgeRecentActivity
          title="Recent Connection Activity"
          activities={activities}
        />

        <ReconcileDuplicatesPanel />

        <ReconcileTransfersPanel onBacklogCount={setDecisionBacklogCount} />

        <RecurringPaymentsPanel />
      </main>
    </div>
  );
}
