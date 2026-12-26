"use client";

// Scheduling slice 6 -- cost read-through panel. READ-ONLY display of cost already computed by
// Work Package Builder (the book of record) -- this component never computes a dollar figure
// itself, it only renders what the API already rolled up. The one write path here is the
// per-activity package picker (assign/unassign), which is a LINK only -- it never sends a cost
// figure anywhere.
//
// 360px-usable: everything below stacks in a single column with no fixed-width table, min 44px
// touch targets (COMPACT_TOUCH_TARGET_PX elsewhere in this folder), and plain-words labels
// (activity labels and package titles, never raw ids) throughout.

import { useState } from "react";
import Link from "next/link";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { ForgeErrorState, ForgeLoadingState } from "@/components/forge/ForgeStates";
import { formatCents } from "@/domains/work-management/packageCosts";

const TOUCH_TARGET_PX = 44;

function formatMoney(cents) {
  return cents === null || cents === undefined ? "—" : formatCents(cents);
}

function formatMonth(monthKey) {
  const [year, month] = monthKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}

async function fetchCostReadThrough(projectId) {
  const response = await fetch(`/api/forge/scheduling/${projectId}/cost-readthrough`);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Unable to load cost data.");
  return body;
}

export default function CostReadThroughPanel({ projectId }) {
  const [pendingTaskCode, setPendingTaskCode] = useState(null);
  const { data, error, isLoading, refresh } = useStaleWhileRevalidate(
    projectId ? `scheduling:cost-readthrough:${projectId}` : null,
    () => fetchCostReadThrough(projectId),
    { ttlMs: 10_000 },
  );

  async function handleAssign(taskCode, workPackageId) {
    setPendingTaskCode(taskCode);
    try {
      if (workPackageId) {
        await fetch(`/api/forge/scheduling/${projectId}/cost-readthrough/assignments/${taskCode}`, {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workPackageId }),
        });
      } else {
        await fetch(`/api/forge/scheduling/${projectId}/cost-readthrough/assignments/${taskCode}`, { method: "DELETE" });
      }
      await refresh();
    } finally {
      setPendingTaskCode(null);
    }
  }

  if (!data && isLoading) return <ForgeLoadingState label="Loading cost data…" />;
  if (!data && error) {
    return <ForgeErrorState title="Cost data is unavailable" detail={error} onRetry={refresh} />;
  }
  if (!data) return null;

  const { rollup, assignablePackages, notApplied } = data;

  return (
    <div className="flex flex-col gap-4 p-3 sm:p-4" data-cost-readthrough-panel>
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-lg font-bold text-slate-950">Cost</h1>
        <Link href={`/forge/scheduling/${projectId}`} style={{ minHeight: TOUCH_TARGET_PX }}
          className="flex items-center rounded-lg border border-slate-300 px-3 text-sm font-bold hover:bg-slate-100">
          Back to board
        </Link>
      </div>

      <p className="text-sm text-slate-600">
        Cost comes from Work Package Builder — this screen only shows it against the schedule. Assign each
        activity to the work package it belongs to below; nothing here changes a cost figure.
      </p>

      {notApplied && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-bold text-amber-900">
          Cost read-through is not available yet — the database change for this feature has not been applied.
        </div>
      )}

      {rollup.incomplete && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          Some assigned work packages have no control estimate yet, so the totals below leave them out.
        </div>
      )}

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="text-xs font-bold uppercase tracking-wide text-slate-500">Project total</div>
        <div className="text-2xl font-bold text-slate-950">{formatMoney(rollup.projectTotalCents)}</div>
      </div>

      <section className="rounded-xl border border-slate-200 bg-white">
        <h2 className="border-b border-slate-200 p-3 text-sm font-bold text-slate-950">Cost by activity</h2>
        <ul className="divide-y divide-slate-100">
          {rollup.byActivity.length === 0 && (
            <li className="p-3 text-sm text-slate-500">No activity is assigned to a work package yet.</li>
          )}
          {rollup.byActivity.map((row) => (
            <li key={row.blockId} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="truncate font-bold text-slate-950">{row.label}</div>
                <div className="text-xs text-slate-500">{row.taskCode}</div>
                {row.packageLinkedBlockCount > 1 && row.packageTotalCents !== null && row.packageTotalCents !== undefined && (
                  <div className="text-xs text-slate-500">
                    Share of {formatMoney(row.packageTotalCents)} package, split across{" "}
                    {row.packageLinkedBlockCount} activities in all schedules
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={row.workPackageId ?? ""}
                  disabled={pendingTaskCode === row.taskCode}
                  onChange={(event) => handleAssign(row.taskCode, event.target.value || null)}
                  style={{ minHeight: TOUCH_TARGET_PX }}
                  className="rounded-lg border border-slate-300 px-2 text-sm font-bold"
                  aria-label={`Work package for ${row.label}`}
                >
                  <option value="">Not assigned</option>
                  {assignablePackages.map((pkg) => (
                    <option key={pkg.id} value={pkg.id}>{pkg.title}</option>
                  ))}
                </select>
                <div className="w-24 text-right font-bold text-slate-950">{formatMoney(row.costCents)}</div>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white">
        <h2 className="border-b border-slate-200 p-3 text-sm font-bold text-slate-950">Cost by WBS area</h2>
        <ul className="divide-y divide-slate-100">
          {rollup.byWbsNode.map((row) => (
            <li key={row.wbsNodeId} className="flex items-center justify-between p-3">
              <span className="truncate font-bold text-slate-950">{row.name}</span>
              <span className="font-bold text-slate-950">{formatMoney(row.costCents)}</span>
            </li>
          ))}
          {rollup.byWbsNode.length === 0 && <li className="p-3 text-sm text-slate-500">No WBS areas yet.</li>}
        </ul>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white">
        <h2 className="border-b border-slate-200 p-3 text-sm font-bold text-slate-950">Cost by month</h2>
        <ul className="divide-y divide-slate-100">
          {rollup.monthlyCurve.map((row) => (
            <li key={row.month} className="flex items-center justify-between p-3">
              <span className="font-bold text-slate-950">{formatMonth(row.month)}</span>
              <span className="font-bold text-slate-950">{formatMoney(row.costCents)}</span>
            </li>
          ))}
          {rollup.monthlyCurve.length === 0 && <li className="p-3 text-sm text-slate-500">No dated activity assigned yet.</li>}
          {rollup.unphasedCents > 0 && (
            <li className="flex items-center justify-between p-3">
              <span className="font-bold text-slate-950">No start date yet (not in any month)</span>
              <span className="font-bold text-slate-950">{formatMoney(rollup.unphasedCents)}</span>
            </li>
          )}
        </ul>
      </section>
    </div>
  );
}
