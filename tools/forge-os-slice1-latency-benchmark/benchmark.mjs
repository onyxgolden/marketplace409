// forge-os slice 1 latency benchmark -- proxy measurement.
//
// Scope and honesty note: this measures ONLY the in-process marginal cost
// forge-os wiring adds on top of the identical auth/DB-boundary mock both
// cohorts share (getForgeApplicationSuite() and the leaf
// assignTransactionToProperty call are the same zero-added-latency mock
// in both cohorts). It is NOT a wall-clock click-to-confirmed-result
// measurement through a real HTTP request, real auth, and a real
// Supabase database -- no authorized, provisioned, isolated live test
// environment (Supabase project/credentials, running dev server) was
// available in this session to run that full protocol. That full,
// end-to-end latency gate is reported as NOT EXECUTED in the result
// file, per the brief's own fallback clause, rather than inventing a
// number. This benchmark instead gives an honest answer to the question
// the proposal's cost framing actually turns on: is the added kernel
// layer "synchronous in-memory object construction with no I/O" cheap
// relative to the 1s gate and the 100ms/10% regression budget. Zero
// writes against any real database happen anywhere in this script.
import { performance } from "node:perf_hooks";

import { dispatchManualTransactionAssignment } from "../../src/forge-os/managers/transaction-review/dispatchManualAssignment.js";

const transaction = Object.freeze({
  id: "transaction-1",
  financialAccountId: "account-1",
  connectionId: "connection-1",
  provider: "plaid",
  providerTransactionId: "provider-transaction-1",
  providerAccountId: "provider-account-1",
  amountCents: 12500,
  currencyCode: "USD",
  date: "2026-08-04",
  description: "LOWES",
  merchantName: "LOWES",
  category: ["Home Improvement"],
  pending: false,
  createdAt: "2026-08-04T00:00:00.000Z",
});

const property = Object.freeze({
  id: "property-1",
  name: "Rental 1",
});

const assignmentResult = Object.freeze({
  transaction,
  property,
  rule: Object.freeze({ id: "rule-1" }),
  reviewItem: null,
});

function createForgeApplicationSuite() {
  return Object.freeze({
    financialApplicationSuite: {
      financialOperationsApplication: {
        buildFinancialOperations: async () => ({
          type: "financial-operations",
          actions: [],
        }),
      },
    },
    transactionReviewApplicationSuite: {
      manualAssignmentService: {
        // Zero-added-latency stand-in for the real DB write -- identical
        // in both cohorts, so it contributes nothing to the delta between
        // them. This is the same external-boundary-only mocking pattern
        // every other test in this slice uses.
        assignTransactionToProperty: async (input) => ({
          ...assignmentResult,
          input,
        }),
      },
      bulkAssignmentService: {
        assignTransactionsToProperty: async () => ({ assignedCount: 0 }),
      },
    },
  });
}

function createAuthenticatedApplication() {
  const forgeApplicationSuite = createForgeApplicationSuite();

  return {
    user: { id: "owner-1" },
    getForgeApplicationSuite: async () => forgeApplicationSuite,
  };
}

async function runBaseline() {
  const authenticatedApplication = createAuthenticatedApplication();
  const suite = await authenticatedApplication.getForgeApplicationSuite();

  return suite.transactionReviewApplicationSuite.manualAssignmentService.assignTransactionToProperty(
    {
      transaction,
      property,
      ownerId: "owner-1",
      organizationId: null,
      reviewItem: undefined,
    },
  );
}

async function runCandidate() {
  const authenticatedApplication = createAuthenticatedApplication();

  return dispatchManualTransactionAssignment({
    authenticatedApplication,
    transaction,
    property,
    ownerId: "owner-1",
    organizationId: null,
    reviewItem: undefined,
  });
}

function percentile(sortedSamples, fraction) {
  const index = Math.min(
    sortedSamples.length - 1,
    Math.floor(fraction * sortedSamples.length),
  );

  return sortedSamples[index];
}

async function measureCohort(name, run, { warmupCount, warmCount }) {
  let errorCount = 0;

  const coldStart = performance.now();
  let coldResult;

  try {
    coldResult = await run();
  } catch (error) {
    errorCount += 1;
    coldResult = { error };
  }

  const coldDurationMs = performance.now() - coldStart;

  for (let i = 0; i < warmupCount; i += 1) {
    await run();
  }

  const warmSamples = [];

  for (let i = 0; i < warmCount; i += 1) {
    const start = performance.now();

    try {
      await run();
    } catch {
      errorCount += 1;
    }

    warmSamples.push(performance.now() - start);
  }

  const sorted = [...warmSamples].sort((a, b) => a - b);

  return {
    name,
    coldDurationMs,
    coldResult,
    warmCount: warmSamples.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1],
    errorCount,
    warmSamples: sorted,
  };
}

function formatMs(value) {
  return `${value.toFixed(3)}ms`;
}

async function main() {
  const warmupCount = 5;
  const warmCount = 30;

  const baseline = await measureCohort(
    "baseline (direct manualAssignmentService call)",
    runBaseline,
    { warmupCount, warmCount },
  );

  const candidate = await measureCohort(
    "candidate (forge-os wired dispatch)",
    runCandidate,
    { warmupCount, warmCount },
  );

  const regressionP95 = candidate.p95 - baseline.p95;
  const regressionThresholdMs = Math.max(
    100,
    baseline.p95 * 0.1,
  );

  const report = {
    cohortSize: warmCount,
    warmupPerCohort: warmupCount,
    baseline: {
      coldMs: baseline.coldDurationMs,
      warmP50Ms: baseline.p50,
      warmP95Ms: baseline.p95,
      warmMaxMs: baseline.max,
      errorCount: baseline.errorCount,
    },
    candidate: {
      coldMs: candidate.coldDurationMs,
      warmP50Ms: candidate.p50,
      warmP95Ms: candidate.p95,
      warmMaxMs: candidate.max,
      errorCount: candidate.errorCount,
    },
    regressionP95Ms: regressionP95,
    regressionThresholdMs,
    gate: {
      candidateP95UnderOneSecond: candidate.p95 <= 1000,
      regressionWithinThreshold: regressionP95 <= regressionThresholdMs,
    },
  };

  console.log(JSON.stringify(report, null, 2));

  console.log("\n--- summary ---");
  console.log(
    `baseline  cold=${formatMs(baseline.coldDurationMs)}  warm p50=${formatMs(baseline.p50)}  p95=${formatMs(baseline.p95)}  max=${formatMs(baseline.max)}  errors=${baseline.errorCount}/${warmCount}`,
  );
  console.log(
    `candidate cold=${formatMs(candidate.coldDurationMs)}  warm p50=${formatMs(candidate.p50)}  p95=${formatMs(candidate.p95)}  max=${formatMs(candidate.max)}  errors=${candidate.errorCount}/${warmCount}`,
  );
  console.log(
    `regression (candidate p95 - baseline p95) = ${formatMs(regressionP95)}; threshold = ${formatMs(regressionThresholdMs)} (max of 100ms or 10% of baseline p95)`,
  );
  console.log(
    `gate: candidate p95 <= 1000ms? ${report.gate.candidateP95UnderOneSecond}; regression within threshold? ${report.gate.regressionWithinThreshold}`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
