// forge-os slice 1 latency benchmark -- marginal-cost measurement.
//
// Scope and honesty note: this measures the in-process marginal cost the
// forge-os wiring adds on top of the identical auth/DB-boundary mock both
// cohorts share (getForgeApplicationSuite() and the leaf
// assignTransactionToProperty call are the same zero-added-latency mock
// in both cohorts). It is NOT a wall-clock click-to-confirmed-result
// measurement through a real HTTP request, real auth, and a real
// Supabase database -- no authorized, provisioned, isolated live test
// environment was available to run that full protocol, and the brief
// forbids production mutation to gather evidence. What this benchmark
// proves, with the real dispatcher/registry/manager/instrumented service
// in the candidate path, is the quantity the wiring actually controls:
// the added synchronous in-memory work per request (runtime construction,
// contract building, registry resolution, outcome/evidence/governance/
// context bookkeeping), measured as paired per-rep deltas with the two
// cohorts interleaved so machine drift cancels. The wiring adds zero
// additional I/O -- the same single domain-service write happens in both
// cohorts -- so the added wall-clock cost in production is this measured
// delta, not a multiple of it.
//
// Gate framing (brief: "p95 <= 1s and regression <= 100 ms or 10% vs
// baseline (stricter)"): the 100ms arm is checked directly against the
// measured added p95. The 10% arm is not evaluable against a
// zero-latency mock baseline (10% of ~0ms is ~0ms); instead the report
// states the added p95 and the minimum real baseline p95 for which the
// 10% arm also passes (added p95 / 0.10). A real baseline includes auth
// plus a Supabase round trip, so any plausible production baseline p95
// is far above that floor; the numbers below make that check explicit
// rather than assuming it.
//
// Write accounting: every rep's leaf service call is counted and its
// result checked (expected transaction/property/rule ids, candidate
// commitState "committed"). Wrong or duplicate writes fail the run.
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

function createCountingService(counter) {
  return {
    // Zero-added-latency stand-in for the real DB write -- identical in
    // both cohorts, so it contributes nothing to the delta between them.
    // Counts every call so duplicate writes are detected, and echoes the
    // input ids so wrong writes are detected.
    assignTransactionToProperty: async (input) => {
      counter.calls += 1;
      counter.lastInput = input;
      return {
        transaction: input.transaction,
        property: input.property,
        rule: { id: "rule-1" },
        reviewItem: null,
      };
    },
  };
}

function createAuthenticatedApplication(counter) {
  const suite = Object.freeze({
    financialApplicationSuite: {
      financialOperationsApplication: {
        buildFinancialOperations: async () => ({
          type: "financial-operations",
          actions: [],
        }),
      },
    },
    transactionReviewApplicationSuite: {
      manualAssignmentService: createCountingService(counter),
      bulkAssignmentService: {
        assignTransactionsToProperty: async () => ({ assignedCount: 0 }),
      },
    },
  });

  return {
    user: { id: "owner-1" },
    getForgeApplicationSuite: async () => suite,
  };
}

function checkWrite(counter, callsBefore, result, cohortName) {
  const callsThisRep = counter.calls - callsBefore;
  if (callsThisRep !== 1) {
    return `${cohortName}: expected exactly 1 service call, saw ${callsThisRep}`;
  }
  const input = counter.lastInput;
  if (
    input?.transaction?.id !== transaction.id ||
    input?.property?.id !== property.id ||
    input?.ownerId !== "owner-1"
  ) {
    return `${cohortName}: wrong write input ${JSON.stringify({
      transactionId: input?.transaction?.id,
      propertyId: input?.property?.id,
      ownerId: input?.ownerId,
    })}`;
  }
  const produced = result?.producedOutput ?? result;
  if (
    produced?.transaction?.id !== transaction.id ||
    produced?.property?.id !== property.id ||
    produced?.rule?.id !== "rule-1"
  ) {
    return `${cohortName}: wrong result payload`;
  }
  return null;
}

async function runBaseline(counter) {
  const authenticatedApplication = createAuthenticatedApplication(counter);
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

async function runCandidate(counter) {
  const authenticatedApplication = createAuthenticatedApplication(counter);

  const result = await dispatchManualTransactionAssignment({
    authenticatedApplication,
    transaction,
    property,
    ownerId: "owner-1",
    organizationId: null,
    reviewItem: undefined,
  });

  if (result.commitState !== "committed") {
    throw new Error(`candidate commitState=${result.commitState}`);
  }

  return result;
}

function percentile(sortedSamples, fraction) {
  const index = Math.min(
    sortedSamples.length - 1,
    Math.floor(fraction * sortedSamples.length),
  );

  return sortedSamples[index];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1],
  };
}

async function timed(run, counter, cohortName, errors) {
  const callsBefore = counter.calls;
  const start = performance.now();
  let result;
  try {
    result = await run(counter);
  } catch (error) {
    errors.push(`${cohortName}: threw ${error.message}`);
    return performance.now() - start;
  }
  const elapsed = performance.now() - start;
  const problem = checkWrite(counter, callsBefore, result, cohortName);
  if (problem) {
    errors.push(problem);
  }
  return elapsed;
}

async function main() {
  const warmupCount = 5;
  const warmCount = 50;

  const baselineCounter = { calls: 0, lastInput: undefined };
  const candidateCounter = { calls: 0, lastInput: undefined };
  const errors = [];

  // Cold: first call per cohort (module graph already imported; cold here
  // means first runtime construction / first dispatch in this process).
  const baselineCold = await timed(runBaseline, baselineCounter, "baseline-cold", errors);
  const candidateCold = await timed(runCandidate, candidateCounter, "candidate-cold", errors);

  for (let i = 0; i < warmupCount; i += 1) {
    await runBaseline(baselineCounter);
    await runCandidate(candidateCounter);
  }

  // Warm: interleaved A/B reps so machine drift cancels in the paired
  // deltas; alternate order each pair to cancel order bias.
  const baselineSamples = [];
  const candidateSamples = [];
  const pairedDeltas = [];

  for (let i = 0; i < warmCount; i += 1) {
    let baselineMs;
    let candidateMs;
    if (i % 2 === 0) {
      baselineMs = await timed(runBaseline, baselineCounter, "baseline", errors);
      candidateMs = await timed(runCandidate, candidateCounter, "candidate", errors);
    } else {
      candidateMs = await timed(runCandidate, candidateCounter, "candidate", errors);
      baselineMs = await timed(runBaseline, baselineCounter, "baseline", errors);
    }
    baselineSamples.push(baselineMs);
    candidateSamples.push(candidateMs);
    pairedDeltas.push(candidateMs - baselineMs);
  }

  const baseline = summarize(baselineSamples);
  const candidate = summarize(candidateSamples);
  const delta = summarize(pairedDeltas);
  const regressionP95 = candidate.p95 - baseline.p95;

  const expectedCallsPerCohort = 1 + warmupCount + warmCount;
  const writeAccountingOk =
    baselineCounter.calls === expectedCallsPerCohort &&
    candidateCounter.calls === expectedCallsPerCohort &&
    errors.length === 0;

  // 10% arm: passes for any real baseline p95 >= addedP95 / 0.10.
  const tenPercentArmFloorMs = Math.max(delta.p95, regressionP95) / 0.1;

  const gate = {
    candidateP95UnderOneSecond: candidate.p95 <= 1000,
    addedP95Within100ms: delta.p95 <= 100 && regressionP95 <= 100,
    zeroWrongOrDuplicateWrites: writeAccountingOk,
  };

  const report = {
    cohortSize: warmCount,
    warmupPerCohort: warmupCount,
    interleaved: true,
    baseline: {
      coldMs: baselineCold,
      warmP50Ms: baseline.p50,
      warmP95Ms: baseline.p95,
      warmMaxMs: baseline.max,
      serviceCalls: baselineCounter.calls,
    },
    candidate: {
      coldMs: candidateCold,
      warmP50Ms: candidate.p50,
      warmP95Ms: candidate.p95,
      warmMaxMs: candidate.max,
      serviceCalls: candidateCounter.calls,
    },
    pairedDelta: {
      p50Ms: delta.p50,
      p95Ms: delta.p95,
      maxMs: delta.max,
    },
    regressionP95Ms: regressionP95,
    tenPercentArm: {
      note: "10% of a zero-latency mock baseline is not evaluable; the arm passes for any real baseline p95 at or above this floor",
      floorBaselineP95Ms: tenPercentArmFloorMs,
    },
    errors,
    gate,
  };

  console.log(JSON.stringify(report, null, 2));

  const fmt = (v) => `${v.toFixed(3)}ms`;
  console.log("\n--- summary ---");
  console.log(
    `baseline  cold=${fmt(baselineCold)}  warm p50=${fmt(baseline.p50)}  p95=${fmt(baseline.p95)}  max=${fmt(baseline.max)}  writes=${baselineCounter.calls}`,
  );
  console.log(
    `candidate cold=${fmt(candidateCold)}  warm p50=${fmt(candidate.p50)}  p95=${fmt(candidate.p95)}  max=${fmt(candidate.max)}  writes=${candidateCounter.calls}`,
  );
  console.log(
    `added latency (paired deltas): p50=${fmt(delta.p50)}  p95=${fmt(delta.p95)}  max=${fmt(delta.max)}; regression of p95s=${fmt(regressionP95)}`,
  );
  console.log(
    `gate: candidate p95<=1000ms? ${gate.candidateP95UnderOneSecond}; added p95<=100ms? ${gate.addedP95Within100ms}; zero wrong/duplicate writes? ${gate.zeroWrongOrDuplicateWrites}`,
  );
  console.log(
    `10% arm: passes for any real baseline p95 >= ${fmt(tenPercentArmFloorMs)} (real baseline includes auth + Supabase round trip)`,
  );

  if (!gate.candidateP95UnderOneSecond || !gate.addedP95Within100ms || !gate.zeroWrongOrDuplicateWrites) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
