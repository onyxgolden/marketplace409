// FORGE OS slice 1 fix round 1 — P1-B binding latency gate.
//
// Ratified protocol: actual authenticated HTTP -> composition -> DB ->
// confirmed result, baseline vs candidate paired, same actor/device/
// network, cold and warm cohorts separately, >=30 reps/cohort, raw
// p50/p95/max/errors, server segment timings, actual write counts.
// Gates: candidate p95 <= 1s AND regression <= min(100ms, 10% of
// baseline p95), zero wrong/duplicate writes.
//
// Environment (isolated, zero production writes): the real route
// handlers served over real loopback HTTP (node:http + fetch), the real
// createForgeApplicationSuite composition, and a real PGlite Postgres
// with production RLS — the same harness as P1-A/P1-C. The auth
// boundary is the approved controlled seam (the authenticated-
// application factory), identical for both cohorts. Baseline = the
// verbatim pre-wiring handler; candidate = the wired route.
//
// Warm cohort: persistent server + environment per handler, 5 warmup
// reps discarded, 50 paired reps interleaved with alternating order,
// unique transaction id per rep (unique rule id, real writes).
// Cold cohort: 30 paired reps; each rep resets the module registry
// (fresh module graph = cold server start), builds a fresh
// environment + server, and times the first request. Module-import
// time is recorded as its own segment and also folded into a
// cold-total figure (serverless-style cold start).
//
// Results are written to tools/forge-os-slice1-latency-benchmark/
// fr1-results.json and asserted against both gate arms. This file is
// the evidence generator; it is not part of the fast unit suites.
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ??=
    "http://127.0.0.1:9";
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??=
    "test-placeholder-key";
  return {
    createAuthenticatedForgeApplication: vi.fn(),
  };
});

vi.mock(
  "@/lib/supabase/createAuthenticatedForgeApplication",
  () => ({
    createAuthenticatedForgeApplication:
      mocks.createAuthenticatedForgeApplication,
  }),
);

function findRepoRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i += 1) {
    try {
      readFileSync(path.join(dir, "package.json"), "utf8");
      return dir;
    } catch {
      dir = path.dirname(dir);
    }
  }
  throw new Error("p1b-latency: repo root not found");
}

const REPO_ROOT = findRepoRoot();

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const index = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[Math.max(0, index)];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted[sorted.length - 1] ?? null,
    min: sorted[0] ?? null,
    raw: sorted,
  };
}

// Serves a route handler over real loopback HTTP. The handler receives
// a real Request built from the wire bytes; the Response is written
// back over the wire. Server-side handler time is captured per request.
async function serveHandler(handler) {
  const serverTimings = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    const startedAt = performance.now();
    try {
      const response = await handler(
        new Request(
          `http://127.0.0.1${req.url}`,
          {
            method: req.method,
            headers: req.headers,
            body: body || undefined,
          },
        ),
      );
      const text = await response.text();
      serverTimings.push(performance.now() - startedAt);
      res.writeHead(response.status, {
        "content-type":
          response.headers.get("content-type") ??
          "application/json",
      });
      res.end(text);
    } catch (error) {
      serverTimings.push(performance.now() - startedAt);
      res.writeHead(500, {
        "content-type": "application/json",
      });
      res.end(
        JSON.stringify({ error: String(error?.message ?? error) }),
      );
    }
  });
  await new Promise((resolve) =>
    server.listen(0, "127.0.0.1", resolve),
  );
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/api/transactions/assign-property`,
    serverTimings,
    close: () =>
      new Promise((resolve) => server.close(resolve)),
  };
}

async function timedRequest(url, body) {
  const startedAt = performance.now();
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const parsed = await response.json();
  return {
    roundTripMs: performance.now() - startedAt,
    status: response.status,
    body: parsed,
  };
}

describe("P1-B binding latency gate (isolated HTTP protocol)", {
  timeout: 1800000,
}, () => {
  it("runs paired baseline/candidate cold+warm cohorts and evaluates both gate arms", async () => {
    const results = {
      protocol:
        "authenticated HTTP (loopback) -> real composition -> PGlite DB (production RLS) -> confirmed result; auth boundary controlled at the authenticated-application factory seam, identical for both cohorts",
      actor: "single actor (OWNER_A), same process/host/network for both cohorts",
      warm: {},
      cold: {},
      gates: {},
    };

    const {
      OWNER_A,
      createProductionCompositionEnvironment,
      property,
      transaction,
    } = await import("./productionCompositionHarness.js");
    const { POST } = await import("../route");
    const { baselinePost } = await import(
      "../__forge-os-negative-control__/baselineRouteHandler.js"
    );

    const handlers = {
      baseline: baselinePost,
      candidate: POST,
    };

    // ---------- Warm cohort ----------
    const warmSamples = { baseline: [], candidate: [] };
    const warmSegments = {
      baseline: { server: [], dbWrite: [], composition: [] },
      candidate: { server: [], dbWrite: [], composition: [] },
    };
    const warmWrites = { baseline: 0, candidate: 0 };
    const warmErrors = { baseline: 0, candidate: 0 };

    const warmSetups = {};
    for (const label of ["baseline", "candidate"]) {
      const env = await createProductionCompositionEnvironment();
      const app = env.createAuthenticatedApplication({
        actorUid: OWNER_A,
      });
      const served = await serveHandler(handlers[label]);
      warmSetups[label] = { env, app, served };
    }

    const WARMUP = 5;
    const WARM_REPS = 100;
    const warmPairedDeltas = [];
    let repCounter = 0;
    async function warmRep(label) {
      const { app, served } = warmSetups[label];
      mocks.createAuthenticatedForgeApplication.mockResolvedValue(
        app,
      );
      repCounter += 1;
      const body = {
        transaction: {
          ...transaction,
          id: `warm-${label}-${repCounter}`,
        },
        property,
      };
      const attemptsBefore =
        app.supabaseClient.mutationAttempts.length;
      const serverBefore = served.serverTimings.length;
      const outcome = await timedRequest(served.url, body);
      const attempts =
        app.supabaseClient.mutationAttempts.slice(attemptsBefore);
      return { outcome, attempts, serverBefore, served, app };
    }

    for (let i = 0; i < WARMUP; i += 1) {
      await warmRep("baseline");
      await warmRep("candidate");
    }

    // Composition builds once per app (first warmup rep); record it
    // as the warm cohort's composition segment.
    for (const label of ["baseline", "candidate"]) {
      if (warmSetups[label].app.suiteBuildMs != null) {
        warmSegments[label].composition.push(
          warmSetups[label].app.suiteBuildMs,
        );
      }
    }

    for (let rep = 0; rep < WARM_REPS; rep += 1) {
      const order =
        rep % 2 === 0
          ? ["baseline", "candidate"]
          : ["candidate", "baseline"];
      const pairRoundTrips = {};
      for (const label of order) {
        const { outcome, attempts, serverBefore, served } =
          await warmRep(label);
        pairRoundTrips[label] = outcome.roundTripMs;
        if (outcome.status !== 200 || outcome.body.success !== true) {
          warmErrors[label] += 1;
        }
        warmSamples[label].push(outcome.roundTripMs);
        warmSegments[label].server.push(
          served.serverTimings[serverBefore],
        );
        for (const attempt of attempts) {
          if (attempt.applied) warmWrites[label] += 1;
          warmSegments[label].dbWrite.push(
            attempt.durationMs ?? 0,
          );
        }
      }
      warmPairedDeltas.push(
        pairRoundTrips.candidate - pairRoundTrips.baseline,
      );
    }

    for (const label of ["baseline", "candidate"]) {
      const rows = await warmSetups[label].env.ruleRows();
      results.warm[label] = {
        roundTrip: summarize(warmSamples[label]),
        segments: {
          serverHandler: summarize(warmSegments[label].server),
          dbWrite: summarize(warmSegments[label].dbWrite),
          compositionFirstBuildMs:
            warmSegments[label].composition[0] ?? null,
        },
        writesApplied: warmWrites[label],
        rowsInDb: rows.length,
        errors: warmErrors[label],
        reps: WARM_REPS,
      };
      await warmSetups[label].served.close();
      await warmSetups[label].env.close();
    }

    // ---------- Cold cohort ----------
    const COLD_REPS = 30;
    const coldSamples = { baseline: [], candidate: [] };
    const coldTotals = { baseline: [], candidate: [] };
    const coldSegments = {
      baseline: { moduleImport: [], server: [], dbWrite: [], composition: [] },
      candidate: { moduleImport: [], server: [], dbWrite: [], composition: [] },
    };
    const coldWrites = { baseline: 0, candidate: 0 };
    const coldErrors = { baseline: 0, candidate: 0 };

    for (let rep = 0; rep < COLD_REPS; rep += 1) {
      const order =
        rep % 2 === 0
          ? ["baseline", "candidate"]
          : ["candidate", "baseline"];
      for (const label of order) {
        vi.resetModules();
        const importStartedAt = performance.now();
        const harness = await import(
          "./productionCompositionHarness.js"
        );
        const handlerModule =
          label === "candidate"
            ? await import("../route")
            : await import(
                "../__forge-os-negative-control__/baselineRouteHandler.js"
              );
        const handler =
          label === "candidate"
            ? handlerModule.POST
            : handlerModule.baselinePost;
        const importMs =
          performance.now() - importStartedAt;

        const env =
          await harness.createProductionCompositionEnvironment();
        try {
          const app = env.createAuthenticatedApplication({
            actorUid: harness.OWNER_A,
          });
          mocks.createAuthenticatedForgeApplication.mockResolvedValue(
            app,
          );
          const served = await serveHandler(handler);
          try {
            const outcome = await timedRequest(served.url, {
              transaction: {
                ...harness.transaction,
                id: `cold-${label}-${rep}`,
              },
              property: harness.property,
            });
            if (
              outcome.status !== 200 ||
              outcome.body.success !== true
            ) {
              coldErrors[label] += 1;
            }
            coldSamples[label].push(outcome.roundTripMs);
            coldTotals[label].push(
              importMs + outcome.roundTripMs,
            );
            coldSegments[label].moduleImport.push(importMs);
            coldSegments[label].server.push(
              served.serverTimings[0],
            );
            for (const attempt of app.supabaseClient
              .mutationAttempts) {
              if (attempt.applied) coldWrites[label] += 1;
              coldSegments[label].dbWrite.push(
                attempt.durationMs ?? 0,
              );
            }
            if (app.suiteBuildMs != null) {
              coldSegments[label].composition.push(
                app.suiteBuildMs,
              );
            }
            const rows = await env.ruleRows();
            if (rows.length !== 1) {
              coldErrors[label] += 1;
            }
          } finally {
            await served.close();
          }
        } finally {
          await env.close();
        }
      }
    }

    for (const label of ["baseline", "candidate"]) {
      results.cold[label] = {
        roundTrip: summarize(coldSamples[label]),
        coldTotalWithModuleImport: summarize(coldTotals[label]),
        segments: {
          moduleImport: summarize(
            coldSegments[label].moduleImport,
          ),
          serverHandler: summarize(coldSegments[label].server),
          dbWrite: summarize(coldSegments[label].dbWrite),
          composition: summarize(
            coldSegments[label].composition,
          ),
        },
        writesApplied: coldWrites[label],
        errors: coldErrors[label],
        reps: COLD_REPS,
      };
    }

    // ---------- Gates ----------
    function evaluateGate(cohort) {
      const base = results[cohort].baseline.roundTrip;
      const cand = results[cohort].candidate.roundTrip;
      const regression = cand.p95 - base.p95;
      const tenPercentArm = 0.1 * base.p95;
      const stricterArm = Math.min(100, tenPercentArm);
      return {
        candidateP95Ms: cand.p95,
        baselineP95Ms: base.p95,
        regressionP95Ms: regression,
        absoluteCap: {
          limitMs: 1000,
          pass: cand.p95 <= 1000,
        },
        hundredMsArm: {
          limitMs: 100,
          pass: regression <= 100,
        },
        tenPercentArm: {
          limitMs: tenPercentArm,
          pass: regression <= tenPercentArm,
        },
        stricterArm: {
          limitMs: stricterArm,
          pass: regression <= stricterArm,
        },
        zeroWrongOrDuplicateWrites:
          results[cohort].candidate.writesApplied ===
            results[cohort].candidate.reps &&
          results[cohort].baseline.writesApplied ===
            results[cohort].baseline.reps,
        errors: {
          baseline: results[cohort].baseline.errors,
          candidate: results[cohort].candidate.errors,
        },
      };
    }

    results.gates.warm = evaluateGate("warm");
    results.gates.cold = evaluateGate("cold");
    results.warm.pairedDelta = summarize(warmPairedDeltas);

    const outPath = path.join(
      REPO_ROOT,
      "tools/forge-os-slice1-latency-benchmark/fr1-results.json",
    );
    writeFileSync(outPath, JSON.stringify(results, null, 2));

    console.log(
      "P1-B gates:",
      JSON.stringify(results.gates, null, 2),
    );

    for (const cohort of ["warm", "cold"]) {
      const gate = results.gates[cohort];
      expect(gate.absoluteCap.pass, `${cohort} absolute cap`).toBe(
        true,
      );
      expect(gate.stricterArm.pass, `${cohort} stricter arm`).toBe(
        true,
      );
      expect(
        gate.zeroWrongOrDuplicateWrites,
        `${cohort} write accounting`,
      ).toBe(true);
      expect(gate.errors.candidate, `${cohort} errors`).toBe(0);
    }
  });
});
