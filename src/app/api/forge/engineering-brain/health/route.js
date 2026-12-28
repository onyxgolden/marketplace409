import { NextResponse } from "next/server";

import { createClient } from "@/lib/supabase/server";
import { ProgrammerAuthorizationApplication } from "@/application/developer/ProgrammerAuthorizationApplication";

import {
  fetchVerifiedRunSnapshot,
  BrainSnapshotDegradedError,
} from "../../../../../../scripts/engineering-brain/persistence/readEngineeringBrainFromSupabase.mjs";
import { getRegistry } from "../../../../../../scripts/engineering-brain/runtimeCoverageRegistry.mjs";
import {
  aggregateHealth,
  parseWatchdogConfiguredEnabled,
} from "../../../../../../scripts/engineering-brain/health/aggregateHealth.mjs";
import { assembleFindings } from "../../../../../../scripts/engineering-brain/health/assembleFindings.mjs";
import { matchRegressions } from "../../../../../../scripts/engineering-brain/health/matchRegressions.mjs";
import { prioritizeFindings } from "../../../../../../scripts/engineering-brain/health/prioritizeFindings.mjs";
import { buildTriageQueue } from "../../../../../../scripts/engineering-brain/health/buildTriageQueue.mjs";
import { buildEvidencePacket } from "../../../../../../scripts/engineering-brain/health/buildEvidencePacket.mjs";

// Slice 5: unified engineering-health snapshot. Read-only.
// Slice 6: adds deterministic triage queue + evidence packets, computed
// server-side from the same snapshot. Still read-only; no new auth surface.
// Same authorization posture as the query route: programmer-only, 404 (not
// 403) on unauthorized, caller's own session so RLS does the enforcement.
//
// Watchdog honesty (Part A fix): watchdog state is derived from explicit
// evidence/config, never hard-coded. This route supplies CONFIGURATION
// only, read at request time from ENGINEERING_BRAIN_WATCHDOG_ENABLED
// ("true"/"false"; unset or anything else = unknown, never false-by-
// default). There is no persisted watchdog last-run evidence readable
// from here today — the watchdog runner writes only its host-local alert
// state/stdout summary, and this route must not acquire a service-role
// key or invoke the watchdog CLI against production to invent one. So
// lastEvaluatedAt stays null and the state falls to "unavailable"
// (liveness unknown) unless configuration explicitly says disabled.
// When a persisted evidence source lands, pass its last evaluation here
// and fresh evidence (<=90 min) will derive "confirmed"/active.
export async function GET(request) {
  const supabase = await createClient();
  const authorization = await new ProgrammerAuthorizationApplication({ supabase }).loadAuthorization();
  if (!authorization.ok || !authorization.authorized) {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  const capabilities = getRegistry();

  let latestRun = null;
  let runStatus = "unavailable";
  let newerUnverifiedStatus = null;
  let bugFixCount = null;
  let bugFixes = [];
  let bugFixRowsOk = false;
  try {
    // Only a verified fenced snapshot counts as the index (#960 read-back): a
    // pre-fence completion marker is legacy-unverified, an unapplied fencing
    // migration is schema-not-ready, and the catalog rows are re-verified against
    // the selected generation after reading -- a retention prune mid-read restarts
    // bounded or reports degraded, never a complete-looking truncated catalog.
    const snapshot = await fetchVerifiedRunSnapshot(supabase, {
      includeRecords: false,
      includeBugFixes: true,
    });
    latestRun = snapshot.run;
    runStatus = snapshot.status;
    newerUnverifiedStatus = snapshot.newerUnverifiedStatus;
    if (latestRun) {
      bugFixes = snapshot.bugFixes.map((row) => ({
        sha: row.sha,
        date: row.date,
        subject: row.subject,
        pr: row.pr,
        class: row.class,
        files: row.files || [],
      }));
      bugFixCount = bugFixes.length;
      bugFixRowsOk = true;
    }
  } catch (error) {
    // Fail closed: aggregateHealth marks the index "unavailable". A snapshot that
    // could not verify is labelled degraded, distinct from a plain read failure.
    latestRun = null;
    runStatus = error instanceof BrainSnapshotDegradedError ? "degraded" : "unavailable";
    bugFixes = [];
    bugFixRowsOk = false;
  }

  const watchdogEvidence = {
    configuredEnabled: parseWatchdogConfiguredEnabled(process.env.ENGINEERING_BRAIN_WATCHDOG_ENABLED),
    lastEvaluatedAt: null,
    capabilitiesEvaluated: null,
    source:
      "env:ENGINEERING_BRAIN_WATCHDOG_ENABLED (configuration only; " +
      "no persisted watchdog last-run evidence is readable from this route)",
  };
  const health = aggregateHealth({ capabilities, latestRun, bugFixCount, bugFixRowsOk, watchdogEvidence });
  const findings = assembleFindings({ capabilities, bugFixes, bugFixesLoadFailed: !bugFixRowsOk && latestRun !== null });

  // Slice 6: deterministic triage. Pure transforms over the same evidence;
  // no additional data sources, no writes.
  //
  // Regression exposure: at plain snapshot time there is no revision under
  // review, so no changed-paths context exists. Callers may pass
  // ?changedPaths=a,b,c (max 500, same bound as the regression-check
  // endpoint) to evaluate a hypothetical change set; exposures are then
  // computed with matchRegressions and flow into the severity boost and
  // evidence packets. Without the param, exposures are NOT computed and the
  // response marks regressionExposureEvaluated=false — the UI renders
  // "not evaluated (no changed-paths context)" instead of silently empty.
  let changedPaths = [];
  try {
    const raw = new URL(request?.url ?? "", "http://localhost").searchParams.get("changedPaths");
    if (raw) {
      changedPaths = raw.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 500);
    }
  } catch {
    // No parseable URL (e.g. direct invocation in tests) → no changed paths.
    changedPaths = [];
  }
  const exposures = matchRegressions({ changedPaths, bugCatalog: bugFixes, revision: null });
  const regressionExposureEvaluated = changedPaths.length > 0;

  const prioritized = prioritizeFindings({ findings, capabilities, exposures });
  const triage = buildTriageQueue({ prioritized });
  // Evidence packets are built per item on demand by the UI from the same
  // payload; include a packet per queue item here so the client needs no
  // extra round-trip. Packets are read-only derivations.
  const packets = {};
  for (const item of triage) {
    packets[item.id] = buildEvidencePacket({
      item,
      health,
      capabilities,
      exposures,
      bugCatalog: bugFixes,
    });
  }

  return NextResponse.json({
    success: true,
    runStatus,
    newerUnverifiedStatus,
    health,
    findings,
    triage,
    packets,
    regressionExposureEvaluated,
  });
}
