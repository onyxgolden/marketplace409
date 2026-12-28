/**
 * aggregateHealth.mjs — Slice 5: pure aggregation of Brain health signals.
 *
 * Combines the static runtime-coverage registry, the latest index run
 * metadata, and bug-catalog stats into a single health snapshot. Every
 * section carries an explicit state and provenance; nothing is fabricated.
 *
 * Health states:
 *   "confirmed"    — derived from real, fresh evidence
 *   "suspected"    — evidence suggests but does not prove
 *   "unavailable"  — evidence source missing or unreadable
 *   "stale"        — evidence exists but is older than its expected cadence
 *   "not-enabled"  — the capability exists but its monitor is not running
 *
 * Watchdog state is DERIVED from explicit evidence/config input
 * (`watchdogEvidence`), never hard-coded (Part A verification FAIL,
 * 2026-12-28: the previous constant "not-enabled" contradicted a watchdog
 * running every 30 minutes). Configuration and liveness are distinct:
 * config-disabled -> "not-enabled"; enabled + fresh last-run evidence ->
 * "confirmed" (active); enabled + old evidence -> "stale"; missing or
 * unreadable evidence -> "unavailable" with enabled:null when the
 * configuration itself is unknown — never disabled-by-default, and never
 * "actively monitoring" without fresh evidence.
 */

export const HEALTH_STATES = Object.freeze([
  "confirmed",
  "suspected",
  "unavailable",
  "stale",
  "not-enabled",
]);

/** Capabilities whose evidence is expected at least this often (ms). */
const STALE_AFTER_MS = 36 * 60 * 60 * 1000; // 36h — generous for daily cadences

/**
 * Watchdog runs on a 30-minute cadence; last-run evidence at most 3
 * cadences old (90 min) still proves liveness. Older than that, liveness
 * is unknown ("stale"), however the watchdog is configured.
 */
export const WATCHDOG_FRESH_MS = 90 * 60 * 1000;

/**
 * Parse an operator config value (e.g. an env var) into a tri-state
 * configured-enabled flag: "true" -> true, "false" -> false, anything
 * else (unset, empty, garbage) -> null (unknown). Unknown must never
 * collapse to false: that is exactly the false-by-default dishonesty the
 * Part A verification failed.
 */
export function parseWatchdogConfiguredEnabled(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return null;
}

/**
 * Derive the watchdog health section from explicit evidence/config.
 *
 * @param {object|null} watchdogEvidence
 * @param {boolean|null} watchdogEvidence.configuredEnabled — operator
 *   configuration: true/false when known, null when unknown/unreadable
 * @param {string|null} [watchdogEvidence.lastEvaluatedAt] — ISO timestamp
 *   of the last watchdog evaluation, from persisted evidence; null when
 *   no readable last-run evidence exists
 * @param {number|null} [watchdogEvidence.capabilitiesEvaluated] — count
 *   from that evaluation; 0 means an aborted run, not monitoring
 * @param {string} [watchdogEvidence.source] — provenance label
 * @param {number} now — epoch ms
 */
export function deriveWatchdogSection(watchdogEvidence, now = Date.now()) {
  const evidence =
    watchdogEvidence && typeof watchdogEvidence === "object" && !Array.isArray(watchdogEvidence)
      ? watchdogEvidence
      : null;
  const configuredEnabled =
    evidence && typeof evidence.configuredEnabled === "boolean" ? evidence.configuredEnabled : null;
  const source =
    evidence && typeof evidence.source === "string" && evidence.source
      ? evidence.source
      : "watchdog evidence (no source supplied)";
  const rawLast = evidence ? evidence.lastEvaluatedAt : null;
  const lastMs = typeof rawLast === "string" && rawLast ? Date.parse(rawLast) : null;
  const rawCount = evidence ? evidence.capabilitiesEvaluated : null;
  const capabilitiesEvaluated =
    typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : null;
  // A present-but-invalid count (negative, non-numeric) is unreadable
  // evidence, distinct from an absent count.
  const countUnreadable = rawCount !== null && rawCount !== undefined && capabilitiesEvaluated === null;

  const base = {
    provenance: source,
    configuredEnabled,
    lastEvaluatedAt: typeof rawLast === "string" && rawLast ? rawLast : null,
    capabilitiesEvaluated,
  };

  // Classify the last-run evidence itself, before configuration.
  // "fresh" | "stale" | "missing" | "invalid" | "future" | "aborted"
  let liveness;
  if (rawLast === null || rawLast === undefined || rawLast === "") liveness = "missing";
  else if (lastMs === null || !Number.isFinite(lastMs)) liveness = "invalid";
  else if (lastMs > now) liveness = "future";
  else if (countUnreadable || capabilitiesEvaluated === 0) liveness = "aborted";
  else if (now - lastMs <= WATCHDOG_FRESH_MS) liveness = "fresh";
  else liveness = "stale";

  if (configuredEnabled === false) {
    if (liveness === "fresh") {
      // Configuration and evidence contradict each other; surface the
      // conflict instead of silently reporting either side.
      return {
        ...base,
        state: "suspected",
        enabled: false,
        active: null,
        detail:
          `Configuration says the watchdog is disabled, but fresh run evidence (${rawLast}) ` +
          "contradicts it. This conflict needs operator review; neither state is confirmed.",
      };
    }
    return {
      ...base,
      state: "not-enabled",
      enabled: false,
      active: false,
      detail:
        "The independent watchdog scheduler is disabled by configuration. It is not actively monitoring." +
        (base.lastEvaluatedAt ? ` Last recorded evaluation: ${base.lastEvaluatedAt}.` : ""),
    };
  }

  if (liveness === "fresh") {
    return {
      ...base,
      state: "confirmed",
      // Fresh evidence proves enablement even when configuration is
      // unknown; configuredEnabled above preserves what config said.
      enabled: true,
      active: true,
      detail:
        `Watchdog is actively monitoring: last evaluation ${rawLast}` +
        (capabilitiesEvaluated !== null ? `, ${capabilitiesEvaluated} capabilities evaluated` : "") +
        " (within the 90-minute freshness bound for its 30-minute cadence).",
    };
  }

  if (liveness === "stale") {
    return {
      ...base,
      state: "stale",
      enabled: configuredEnabled,
      active: null,
      detail:
        `Last watchdog evaluation (${rawLast}) is older than the 90-minute freshness bound. ` +
        "Liveness is unknown — the watchdog may have stopped; configuration alone does not prove it is running.",
    };
  }

  // missing / invalid / future / aborted: evidence-unavailable. Enabled
  // mirrors known configuration (true stays true, unknown stays null);
  // it is never false-by-default and liveness is never claimed.
  const reason =
    liveness === "invalid"
      ? `Last watchdog evaluation timestamp is invalid (${rawLast}); treated as unavailable, not fresh.`
      : liveness === "future"
        ? `Last watchdog evaluation is future-dated (${rawLast}); its time claim is untrustworthy, treated as unavailable, not fresh.`
        : liveness === "aborted"
          ? "Last watchdog evaluation recorded no capabilities evaluated (aborted run); that is not proof of monitoring."
          : configuredEnabled === true
            ? "Watchdog is configured enabled, but no readable last-run evidence is available to this route."
            : "Watchdog configuration and last-run evidence are both unknown to this route.";
  return {
    ...base,
    state: "unavailable",
    enabled: configuredEnabled,
    active: null,
    detail: `${reason} Watchdog liveness is unknown — neither confirmed active nor confirmed disabled.`,
  };
}

/**
 * @param {object} input
 * @param {Array}  input.capabilities  — CAPABILITIES registry entries
 * @param {object|null} input.latestRun — {generated_at, commit_sha, extractor_version} or null
 * @param {number|null} input.bugFixCount — number of bug fixes in latest run, or null if unknown
 * @param {boolean} [input.bugFixRowsOk=true] — false when the bug-fix count
 *   succeeded but fetching the actual rows failed; the defect list is then
 *   unknown, never "zero defects"
 * @param {object|null} [input.watchdogEvidence] — explicit watchdog
 *   config/last-run evidence for deriveWatchdogSection; omit/null when
 *   no evidence is readable (reports unavailable, never disabled)
 * @param {number} [input.now] — epoch ms, defaults to Date.now()
 * @returns {object} health snapshot
 */
export function aggregateHealth({ capabilities, latestRun, bugFixCount, bugFixRowsOk = true, watchdogEvidence = null, now = Date.now() }) {
  const caps = Array.isArray(capabilities) ? capabilities : [];

  // --- runtime coverage section ---
  const byStatus = {};
  for (const cap of caps) {
    const s = cap.monitoring_status || "unable-to-verify";
    byStatus[s] = (byStatus[s] || 0) + 1;
  }
  const coverageState = caps.length === 0 ? "unavailable" : "confirmed";

  // --- index freshness section ---
  let indexSection;
  if (!latestRun || !latestRun.generated_at) {
    indexSection = {
      state: "unavailable",
      provenance: "supabase:engineering_brain_runs (no run found)",
      detail: "No indexed run found. Run the sync workflow first.",
      generatedAt: null,
      commitSha: null,
    };
  } else {
    const generatedMs = Date.parse(latestRun.generated_at);
    // Fail closed on untrustworthy timestamps: an unparseable or future-dated
    // timestamp must never be reported as fresh/confirmed.
    if (!Number.isFinite(generatedMs)) {
      indexSection = {
        state: "unavailable",
        provenance: "supabase:engineering_brain_runs (latest)",
        detail: `Latest index run has an invalid timestamp (${latestRun.generated_at}). Treated as unavailable, not fresh.`,
        generatedAt: latestRun.generated_at,
        commitSha: latestRun.commit_sha || null,
        extractorVersion: latestRun.extractor_version || null,
      };
    } else if (generatedMs > now) {
      indexSection = {
        state: "stale",
        provenance: "supabase:engineering_brain_runs (latest)",
        detail: `Latest index run is future-dated (${latestRun.generated_at}). Its time claim is untrustworthy; treated as stale, not fresh.`,
        generatedAt: latestRun.generated_at,
        commitSha: latestRun.commit_sha || null,
        extractorVersion: latestRun.extractor_version || null,
      };
    } else {
      const ageMs = now - generatedMs;
      const stale = ageMs > STALE_AFTER_MS;
      indexSection = {
        state: stale ? "stale" : "confirmed",
        provenance: "supabase:engineering_brain_runs (latest)",
        detail: stale
          ? `Latest index run is older than 36h (${latestRun.generated_at}).`
          : "Index is fresh.",
        generatedAt: latestRun.generated_at,
        commitSha: latestRun.commit_sha || null,
        extractorVersion: latestRun.extractor_version || null,
      };
    }
  }

  // --- bug catalog section ---
  // Distinguish "zero defects on record" (count=0, rows loaded OK) from
  // "could not load defect rows" (count known or unknown, rows failed).
  // The latter is UNAVAILABLE — never "no defects", which would imply
  // healthy coverage from a failed read.
  let bugSection;
  if (typeof bugFixCount !== "number") {
    bugSection = {
      state: "unavailable",
      provenance: "supabase:engineering_brain_bug_fixes",
      detail: "Bug catalog unreadable or not yet migrated.",
      count: null,
      rowsOk: false,
    };
  } else if (!bugFixRowsOk) {
    bugSection = {
      state: "unavailable",
      provenance: "supabase:engineering_brain_bug_fixes (latest run)",
      detail:
        `Count query reported ${bugFixCount} fixes, but row details could not be loaded. ` +
        "The defect list is unknown — not confirmed empty.",
      count: bugFixCount,
      rowsOk: false,
    };
  } else {
    bugSection = {
      state: "confirmed",
      provenance: "supabase:engineering_brain_bug_fixes (latest run)",
      detail: `${bugFixCount} recorded fixes in the latest indexed run.`,
      count: bugFixCount,
      rowsOk: true,
    };
  }

  // --- watchdog section: derived from explicit evidence/config only ---
  const watchdogSection = deriveWatchdogSection(watchdogEvidence, now);

  return {
    generatedAt: new Date(now).toISOString(),
    runtimeCoverage: {
      state: coverageState,
      provenance: "scripts/engineering-brain/runtimeCoverageRegistry.mjs (static registry)",
      totalCapabilities: caps.length,
      byMonitoringStatus: byStatus,
      capabilities: caps.map((c) => ({
        id: c.id,
        name: c.name,
        monitoringStatus: c.monitoring_status || "unable-to-verify",
        monitoringNote: c.monitoring_note || null,
        expectedCadence: c.expected_cadence || null,
        executionPath: c.execution_path || null,
      })),
    },
    index: indexSection,
    bugCatalog: bugSection,
    watchdog: watchdogSection,
  };
}
