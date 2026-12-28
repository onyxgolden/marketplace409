import { describe, expect, it } from "vitest";
import { fetchLatestRun, fetchLatestRunStatus, fetchVerifiedRunSnapshot, isVerifiedFencedRun, BrainSchemaNotReadyError, BrainSnapshotDegradedError, fetchRecordsForRun, fetchAllRecordsForRun, fetchExcludedForRun, fetchBugFixesForRun, countRecordsForRun, countExcludedForRun, countBugFixesForRun } from "../readEngineeringBrainFromSupabase.mjs";

function fakeQuery(result) {
  const calls = [];
  const builder = {
    select: (...args) => { calls.push(["select", args]); return builder; },
    eq: (...args) => { calls.push(["eq", args]); return builder; },
    not: (...args) => { calls.push(["not", args]); return builder; },
    order: (...args) => { calls.push(["order", args]); return builder; },
    limit: (...args) => { calls.push(["limit", args]); return builder; },
    range: (...args) => { calls.push(["range", args]); return builder; },
    maybeSingle: () => Promise.resolve(result),
    then: (resolve) => resolve(result),
  };
  builder.__calls = calls;
  return builder;
}

function fakeClient(table) {
  return { from: () => table };
}

// Fans out one fake query builder per `.range()` call, so pagination can be exercised page-by-page
// instead of every request seeing the same static result.
function fakePaginatedClient(pages) {
  const allCalls = [];
  let callIndex = 0;
  return {
    from: () => {
      const page = pages[Math.min(callIndex, pages.length - 1)];
      callIndex += 1;
      const builder = fakeQuery({ data: page, error: null });
      const originalThen = builder.then;
      builder.then = (resolve) => { allCalls.push(builder.__calls); return originalThen(resolve); };
      return builder;
    },
    __allCalls: allCalls,
  };
}

describe("fetchLatestRun", () => {
  it("filters to verified complete runs only, in retention ranking order, and takes one", async () => {
    const table = fakeQuery({ data: { id: "run_1", generated_at: "2026-01-02T00:00:00.000Z", completed_at: "2026-01-02T00:05:00.000Z", expected_record_count: 3, expected_excluded_count: 1, expected_bug_fix_count: 2, child_content_digest: "a".repeat(32), bug_catalog_digest: "b".repeat(32) }, error: null });
    const run = await fetchLatestRun(fakeClient(table));
    expect(run.id).toBe("run_1");
    // #944 fencing: a partial/legacy latest run must never be served as published.
    expect(table.__calls).toContainEqual(["not", ["completed_at", "is", null]]);
    // #960: a bare marker is not proof -- positive fenced evidence is required.
    expect(table.__calls).toContainEqual(["not", ["child_content_digest", "is", null]]);
    expect(table.__calls).toContainEqual(["not", ["bug_catalog_digest", "is", null]]);
    expect(table.__calls).toContainEqual(["not", ["expected_record_count", "is", null]]);
    expect(table.__calls).toContainEqual(["order", ["generated_at", { ascending: false }]]);
    expect(table.__calls).toContainEqual(["order", ["created_at", { ascending: false }]]);
    expect(table.__calls).toContainEqual(["order", ["id", { ascending: false }]]);
    expect(table.__calls).toContainEqual(["limit", [1]]);
  });

  it("propagates a query error", async () => {
    const table = fakeQuery({ data: null, error: { message: "db unreachable" } });
    await expect(fetchLatestRun(fakeClient(table))).rejects.toThrow(/db unreachable/);
  });
});

describe("fetchLatestRunStatus", () => {
  // Distinguishes the complete-only query (has the completed_at filter) from the
  // latest-any query, returning each its own row.
  function statusClient({ complete, latestAny }) {
    return {
      from: () => {
        let completeOnly = false;
        const builder = {
          select: () => builder,
          not: () => { completeOnly = true; return builder; },
          order: () => builder,
          limit: () => builder,
          maybeSingle: () => Promise.resolve({ data: completeOnly ? complete : latestAny, error: null }),
        };
        return builder;
      },
    };
  }
  const completeRun = { id: "run_complete", generated_at: "2026-01-02T00:00:00.000Z", completed_at: "2026-01-02T00:05:00.000Z", expected_record_count: 3, expected_excluded_count: 1, expected_bug_fix_count: 2, child_content_digest: "a".repeat(32), bug_catalog_digest: "b".repeat(32) };

  it("serves the complete run and labels a newer in-progress run separately", async () => {
    const inProgress = { id: "run_partial", generated_at: "2026-01-03T00:00:00.000Z", completed_at: null, expected_record_count: 3, expected_excluded_count: 1, expected_bug_fix_count: 2 };
    const status = await fetchLatestRunStatus(statusClient({ complete: completeRun, latestAny: inProgress }));
    expect(status.run.id).toBe("run_complete");
    expect(status.status).toBe("complete");
    expect(status.newerUnverifiedRun.id).toBe("run_partial");
    expect(status.newerUnverifiedStatus).toBe("in-progress");
  });

  it("negative control: with no complete run, a legacy latest is labelled legacy-unverified, never served", async () => {
    const legacy = { id: "run_legacy", generated_at: "2026-01-03T00:00:00.000Z", completed_at: null, expected_record_count: null, expected_excluded_count: null, expected_bug_fix_count: null };
    const status = await fetchLatestRunStatus(statusClient({ complete: null, latestAny: legacy }));
    expect(status.run).toBeNull();
    expect(status.status).toBe("legacy-unverified");
    expect(status.newerUnverifiedRun.id).toBe("run_legacy");
  });

  it("negative control: with no complete run, an in-progress latest is labelled in-progress, never served", async () => {
    const partial = { id: "run_partial", generated_at: "2026-01-03T00:00:00.000Z", completed_at: null, expected_record_count: 3, expected_excluded_count: 1, expected_bug_fix_count: 2 };
    const status = await fetchLatestRunStatus(statusClient({ complete: null, latestAny: partial }));
    expect(status.run).toBeNull();
    expect(status.status).toBe("in-progress");
  });

  it("reports none when no runs exist at all", async () => {
    const status = await fetchLatestRunStatus(statusClient({ complete: null, latestAny: null }));
    expect(status).toEqual({ run: null, status: "none", newerUnverifiedRun: null, newerUnverifiedStatus: null });
  });
});

describe("fetchRecordsForRun", () => {
  it("scopes by run_id and applies optional filters", async () => {
    const table = fakeQuery({ data: [{ id: "record_0" }], error: null });
    const records = await fetchRecordsForRun(fakeClient(table), "run_1", { sourceType: "sql_rpc_function", authorityLevel: "current" });
    expect(records).toEqual([{ id: "record_0" }]);
    expect(table.__calls).toContainEqual(["eq", ["run_id", "run_1"]]);
    expect(table.__calls).toContainEqual(["eq", ["source_type", "sql_rpc_function"]]);
    expect(table.__calls).toContainEqual(["eq", ["authority_level", "current"]]);
  });

  it("does not apply a filter that was not requested", async () => {
    const table = fakeQuery({ data: [], error: null });
    await fetchRecordsForRun(fakeClient(table), "run_1");
    expect(table.__calls.some((call) => call[0] === "eq" && call[1][0] === "source_type")).toBe(false);
  });

  it("propagates a query error", async () => {
    const table = fakeQuery({ data: null, error: { message: "timeout" } });
    await expect(fetchRecordsForRun(fakeClient(table), "run_1")).rejects.toThrow(/timeout/);
  });
});

describe("fetchAllRecordsForRun", () => {
  it("returns every row on a single short page without a second request", async () => {
    const client = fakePaginatedClient([[{ id: "record_0" }, { id: "record_1" }]]);
    const records = await fetchAllRecordsForRun(client, "run_1", { pageSize: 1000 });
    expect(records).toEqual([{ id: "record_0" }, { id: "record_1" }]);
    expect(client.__allCalls).toHaveLength(1);
  });

  it("pages past a server-side row cap instead of silently truncating -- the exact bug this exists to prevent", async () => {
    const pageOne = Array.from({ length: 3 }, (_, i) => ({ id: `record_${i}` }));
    const pageTwo = [{ id: "record_3" }];
    const client = fakePaginatedClient([pageOne, pageTwo]);
    const records = await fetchAllRecordsForRun(client, "run_1", { pageSize: 3 });
    expect(records).toHaveLength(4);
    expect(records.map((r) => r.id)).toEqual(["record_0", "record_1", "record_2", "record_3"]);
    expect(client.__allCalls).toHaveLength(2);
    expect(client.__allCalls[0]).toContainEqual(["range", [0, 2]]);
    expect(client.__allCalls[1]).toContainEqual(["range", [3, 5]]);
  });

  it("orders by id for a stable cursor across pages", async () => {
    const client = fakePaginatedClient([[{ id: "record_0" }]]);
    await fetchAllRecordsForRun(client, "run_1", { pageSize: 1000 });
    expect(client.__allCalls[0]).toContainEqual(["order", ["id", { ascending: true }]]);
  });

  it("applies optional filters on every page", async () => {
    const client = fakePaginatedClient([[{ id: "record_0" }]]);
    await fetchAllRecordsForRun(client, "run_1", { sourceType: "sql_rpc_function", pageSize: 1000 });
    expect(client.__allCalls[0]).toContainEqual(["eq", ["source_type", "sql_rpc_function"]]);
  });

  it("propagates a query error", async () => {
    const table = fakeQuery({ data: null, error: { message: "timeout" } });
    await expect(fetchAllRecordsForRun(fakeClient(table), "run_1")).rejects.toThrow(/timeout/);
  });
});

describe("fetchExcludedForRun", () => {
  it("scopes by run_id", async () => {
    const table = fakeQuery({ data: [{ id: "excluded_0" }], error: null });
    const excluded = await fetchExcludedForRun(fakeClient(table), "run_1");
    expect(excluded).toEqual([{ id: "excluded_0" }]);
    expect(table.__calls).toContainEqual(["eq", ["run_id", "run_1"]]);
  });
});

describe("countRecordsForRun", () => {
  it("returns Postgres's own exact count, not the length of a possibly-truncated row fetch", async () => {
    const table = fakeQuery({ count: 4459, error: null });
    const count = await countRecordsForRun(fakeClient(table), "run_1");
    expect(count).toBe(4459);
    expect(table.__calls).toContainEqual(["select", ["*", { count: "exact", head: true }]]);
    expect(table.__calls).toContainEqual(["eq", ["run_id", "run_1"]]);
  });

  it("propagates a query error", async () => {
    const table = fakeQuery({ count: null, error: { message: "timeout" } });
    await expect(countRecordsForRun(fakeClient(table), "run_1")).rejects.toThrow(/timeout/);
  });
});

describe("countExcludedForRun", () => {
  it("returns the exact excluded-row count for a run", async () => {
    const table = fakeQuery({ count: 8, error: null });
    const count = await countExcludedForRun(fakeClient(table), "run_1");
    expect(count).toBe(8);
    expect(table.__calls).toContainEqual(["eq", ["run_id", "run_1"]]);
  });
});

describe("fetchBugFixesForRun", () => {
  it("filters by run and orders newest first", async () => {
    const rows = [{ sha: "b" }, { sha: "a" }];
    const table = fakeQuery({ data: rows, error: null });
    const result = await fetchBugFixesForRun(fakeClient(table), "run_9");
    expect(result).toEqual(rows);
    expect(table.__calls).toContainEqual(["eq", ["run_id", "run_9"]]);
    expect(table.__calls).toContainEqual(["order", ["date", { ascending: false }]]);
    expect(table.__calls).toContainEqual(["range", [0, 999]]);
  });

  it("propagates a query error", async () => {
    const table = fakeQuery({ data: null, error: { message: "db down" } });
    await expect(fetchBugFixesForRun(fakeClient(table), "run_9")).rejects.toThrow(/db down/);
  });
});

describe("countBugFixesForRun", () => {
  it("returns the exact bug-fix count for a run", async () => {
    const table = fakeQuery({ count: 28, error: null });
    const count = await countBugFixesForRun(fakeClient(table), "run_9");
    expect(count).toBe(28);
    expect(table.__calls).toContainEqual(["eq", ["run_id", "run_9"]]);
  });
});

// ---------------------------------------------------------------------------
// #960 read-back: in-memory PostgREST-shaped fake implementing the filters,
// ordering, ranges and exact counts the reader actually issues, so selection
// and prune rendezvous are exercised semantically, not by canned responses.
// onQuery({ table, state, tables }) fires before each query resolves -- the
// rendezvous point where a test publishes newer generations and prunes the
// selected run, exactly as the retention cascade would mid-read.
// ---------------------------------------------------------------------------
function memoryClient({ runs = [], records = [], excluded = [], bugFixes = [], schemaReady = true, onQuery = null } = {}) {
  const tables = {
    engineering_brain_runs: runs,
    engineering_brain_records: records,
    engineering_brain_excluded: excluded,
    engineering_brain_bug_fixes: bugFixes,
  };
  const client = {
    tables,
    from(table) {
      const state = { eqs: [], nots: [], orders: [], limit: null, range: null, count: false };
      const execute = (single) => {
        if (onQuery) onQuery({ table, state, tables });
        if (!schemaReady && table === "engineering_brain_runs") {
          const missing = state.nots.find(([column]) => column === "child_content_digest" || column === "bug_catalog_digest");
          if (missing) {
            return { data: null, count: null, error: { code: "42703", message: `column engineering_brain_runs.${missing[0]} does not exist` } };
          }
        }
        let rows = tables[table].filter((row) =>
          state.eqs.every(([column, value]) => row[column] === value)
          && state.nots.every(([column]) => row[column] != null));
        rows = [...rows].sort((a, b) => {
          for (const [column, ascending] of state.orders) {
            if (a[column] < b[column]) return ascending ? -1 : 1;
            if (a[column] > b[column]) return ascending ? 1 : -1;
          }
          return 0;
        });
        if (state.count) return { data: null, count: rows.length, error: null };
        if (state.range) rows = rows.slice(state.range[0], state.range[1] + 1);
        if (state.limit != null) rows = rows.slice(0, state.limit);
        return { data: single ? (rows[0] ?? null) : rows, count: null, error: null };
      };
      const builder = {
        select: (columns, opts) => { state.count = opts?.count === "exact"; return builder; },
        eq: (column, value) => { state.eqs.push([column, value]); return builder; },
        not: (column, operator, value) => { state.nots.push([column, operator, value]); return builder; },
        order: (column, { ascending }) => { state.orders.push([column, ascending]); return builder; },
        limit: (n) => { state.limit = n; return builder; },
        range: (from, to) => { state.range = [from, to]; return builder; },
        maybeSingle: () => Promise.resolve(execute(true)),
        then: (resolve, reject) => Promise.resolve(execute(false)).then(resolve, reject),
      };
      return builder;
    },
  };
  return client;
}

const COUNTS = { records: 5, excluded: 1, bugFixes: 2 };

function fencedRun(id, generatedAt, counts = COUNTS) {
  return {
    id,
    commit_sha: `sha-${id}`,
    index_content_hash: `hash-${id}`,
    generated_at: generatedAt,
    created_at: generatedAt,
    completed_at: generatedAt,
    expected_record_count: counts.records,
    expected_excluded_count: counts.excluded,
    expected_bug_fix_count: counts.bugFixes,
    child_content_digest: "a".repeat(32),
    bug_catalog_digest: "b".repeat(32),
    bug_catalog_head: `head-${id}`,
  };
}

function preFenceMarkedRun(id, generatedAt, counts = COUNTS) {
  // Stamped complete by the pre-fence publisher: marker + counts, null digests.
  return { ...fencedRun(id, generatedAt, counts), child_content_digest: null, bug_catalog_digest: null, bug_catalog_head: null };
}

function seedChildren(tables, run, counts = COUNTS) {
  for (let i = 0; i < counts.records; i += 1) {
    tables.engineering_brain_records.push({ id: `record_${i}`, run_id: run.id, source_path: `src/${run.id}/${i}.js` });
  }
  for (let i = 0; i < counts.excluded; i += 1) {
    tables.engineering_brain_excluded.push({ id: `excluded_${i}`, run_id: run.id, source_path: `src/${run.id}/x${i}.js`, reason: "test" });
  }
  for (let i = 0; i < counts.bugFixes; i += 1) {
    tables.engineering_brain_bug_fixes.push({ id: `bugfix_${i}`, run_id: run.id, sha: `${run.id}-bug${i}`, date: "2026-12-01", subject: "fix", pr: i, class: "c", files: ["src/a.js"] });
  }
}

function seededClient(runs, opts = {}) {
  const client = memoryClient({ runs, ...opts });
  for (const run of runs) seedChildren(client.tables, run);
  return client;
}

// Publish two newer fenced generations and cascade-prune `doomedId`, as the
// retention prune (keep newest 2 complete) would after enough publishes.
function publishNewerAndPrune(tables, doomedId, generations) {
  for (const run of generations) {
    tables.engineering_brain_runs.push(run);
    seedChildren(tables, run);
  }
  tables.engineering_brain_runs = tables.engineering_brain_runs.filter((run) => run.id !== doomedId);
  for (const table of ["engineering_brain_records", "engineering_brain_excluded", "engineering_brain_bug_fixes"]) {
    tables[table] = tables[table].filter((row) => row.run_id !== doomedId);
  }
}

describe("#960 P1a: positive fenced evidence required", () => {
  it("old marked row ahead of a fenced row: serves the fenced row, labels the old mark legacy-unverified", async () => {
    const fenced = fencedRun("run_fenced", "2026-12-28T01:00:00.000Z");
    const oldMarked = preFenceMarkedRun("run_old_marked", "2026-12-28T02:00:00.000Z");
    const status = await fetchLatestRunStatus(seededClient([fenced, oldMarked]));
    expect(status.status).toBe("complete");
    expect(status.run.id).toBe("run_fenced");
    expect(status.newerUnverifiedRun.id).toBe("run_old_marked");
    expect(status.newerUnverifiedStatus).toBe("legacy-unverified");
  });

  it("only an old marked row: distinct legacy-unverified result, never served as complete", async () => {
    const oldMarked = preFenceMarkedRun("run_old_marked", "2026-12-28T02:00:00.000Z");
    const client = seededClient([oldMarked]);
    const status = await fetchLatestRunStatus(client);
    expect(status.run).toBeNull();
    expect(status.status).toBe("legacy-unverified");
    const snapshot = await fetchVerifiedRunSnapshot(client);
    expect(snapshot.run).toBeNull();
    expect(snapshot.status).toBe("legacy-unverified");
    expect(snapshot.records).toBeNull();
  });

  it("absent fencing schema: explicit schema-not-ready, no marker-only fallback", async () => {
    const oldMarked = preFenceMarkedRun("run_old_marked", "2026-12-28T02:00:00.000Z");
    delete oldMarked.child_content_digest;
    delete oldMarked.bug_catalog_digest;
    delete oldMarked.bug_catalog_head;
    const client = seededClient([oldMarked], { schemaReady: false });
    await expect(fetchLatestRun(client)).rejects.toBeInstanceOf(BrainSchemaNotReadyError);
    const status = await fetchLatestRunStatus(client);
    expect(status.run).toBeNull();
    expect(status.status).toBe("schema-not-ready");
    expect(status.newerUnverifiedStatus).toBe("legacy-unverified");
    const snapshot = await fetchVerifiedRunSnapshot(client);
    expect(snapshot.run).toBeNull();
    expect(snapshot.status).toBe("schema-not-ready");
  });

  it("current fenced run is the positive control; malformed/partial evidence is not verified", async () => {
    const fenced = fencedRun("run_fenced", "2026-12-28T01:00:00.000Z");
    expect(isVerifiedFencedRun(fenced)).toBe(true);
    expect(isVerifiedFencedRun({ ...fenced, child_content_digest: "not-a-digest" })).toBe(false);
    expect(isVerifiedFencedRun({ ...fenced, bug_catalog_digest: null })).toBe(false);
    expect(isVerifiedFencedRun({ ...fenced, expected_record_count: null })).toBe(false);
    expect(isVerifiedFencedRun({ ...fenced, completed_at: null })).toBe(false);
    const status = await fetchLatestRunStatus(seededClient([fenced]));
    expect(status.status).toBe("complete");
    expect(status.run.id).toBe("run_fenced");
    expect(status.newerUnverifiedRun).toBeNull();
  });
});

describe("#960 P1b: snapshot survives retention prune or refuses degraded", () => {
  it("real complete-run control: exact records/excluded/bugs across pages, one attempt", async () => {
    const run = fencedRun("run_a", "2026-12-28T01:00:00.000Z");
    const snapshot = await fetchVerifiedRunSnapshot(seededClient([run]), {
      pageSize: 2, includeRecords: true, includeExcluded: true, includeBugFixes: true,
    });
    expect(snapshot.status).toBe("complete");
    expect(snapshot.attempts).toBe(1);
    expect(snapshot.records).toHaveLength(COUNTS.records);
    expect(snapshot.excluded).toHaveLength(COUNTS.excluded);
    expect(snapshot.bugFixes).toHaveLength(COUNTS.bugFixes);
    expect(snapshot.bugCatalogStatus).toBe("complete");
  });

  it("prune rendezvous BEFORE pagination: restarts and serves the newest verified generation whole", async () => {
    const runA = fencedRun("run_a", "2026-12-28T01:00:00.000Z");
    let pruned = false;
    const client = seededClient([runA], {
      onQuery: ({ table, tables }) => {
        if (!pruned && table === "engineering_brain_records") {
          pruned = true;
          publishNewerAndPrune(tables, "run_a", [
            fencedRun("run_b", "2026-12-28T02:00:00.000Z"),
            fencedRun("run_c", "2026-12-28T03:00:00.000Z"),
          ]);
        }
      },
    });
    const snapshot = await fetchVerifiedRunSnapshot(client, { pageSize: 2, includeBugFixes: true });
    expect(snapshot.status).toBe("complete");
    expect(snapshot.attempts).toBe(2);
    expect(snapshot.run.id).toBe("run_c");
    expect(snapshot.records).toHaveLength(COUNTS.records);
    expect(snapshot.records.every((row) => row.run_id === "run_c")).toBe(true);
    expect(snapshot.bugFixes.every((row) => row.run_id === "run_c")).toBe(true);
  });

  it("prune rendezvous DURING pagination: short page is detected, never labelled complete", async () => {
    const runA = fencedRun("run_a", "2026-12-28T01:00:00.000Z");
    let pruned = false;
    const client = seededClient([runA], {
      onQuery: ({ table, state, tables }) => {
        if (!pruned && table === "engineering_brain_records" && state.range?.[0] === 2) {
          pruned = true;
          publishNewerAndPrune(tables, "run_a", [
            fencedRun("run_b", "2026-12-28T02:00:00.000Z"),
            fencedRun("run_c", "2026-12-28T03:00:00.000Z"),
          ]);
        }
      },
    });
    const snapshot = await fetchVerifiedRunSnapshot(client, { pageSize: 2, includeBugFixes: true });
    expect(snapshot.status).toBe("complete");
    expect(snapshot.attempts).toBe(2);
    expect(snapshot.run.id).toBe("run_c");
    expect(snapshot.records).toHaveLength(COUNTS.records);
    expect(snapshot.records.every((row) => row.run_id === "run_c")).toBe(true);
  });

  it("prune after children read but before re-verification: generation check catches it", async () => {
    const runA = fencedRun("run_a", "2026-12-28T01:00:00.000Z");
    let pruned = false;
    const client = seededClient([runA], {
      onQuery: ({ table, state, tables }) => {
        // The post-read re-verification re-fetches the run by id.
        if (!pruned && table === "engineering_brain_runs" && state.eqs.some(([column, value]) => column === "id" && value === "run_a")) {
          pruned = true;
          publishNewerAndPrune(tables, "run_a", [
            fencedRun("run_b", "2026-12-28T02:00:00.000Z"),
            fencedRun("run_c", "2026-12-28T03:00:00.000Z"),
          ]);
        }
      },
    });
    const snapshot = await fetchVerifiedRunSnapshot(client, { pageSize: 2 });
    expect(snapshot.attempts).toBe(2);
    expect(snapshot.run.id).toBe("run_c");
    expect(snapshot.records).toHaveLength(COUNTS.records);
  });

  it("bounded restart exhausted: explicit degraded refusal, no partial complete answer", async () => {
    const runA = fencedRun("run_a", "2026-12-28T01:00:00.000Z");
    let generation = 0;
    const client = seededClient([runA], {
      onQuery: ({ table, state, tables }) => {
        if (table === "engineering_brain_records" && state.range?.[0] === 0 && !state.count) {
          const doomedId = state.eqs.find(([column]) => column === "run_id")?.[1];
          generation += 1;
          publishNewerAndPrune(tables, doomedId, [
            fencedRun(`run_next_${generation}`, `2026-12-28T0${generation + 1}:00:00.000Z`),
          ]);
        }
      },
    });
    const error = await fetchVerifiedRunSnapshot(client, { pageSize: 2, maxAttempts: 2 }).catch((e) => e);
    expect(error).toBeInstanceOf(BrainSnapshotDegradedError);
    expect(error.status).toBe("degraded");
    expect(error.attempts).toBe(2);
  });

  it("optional catalog pruned after records verify: records complete, catalog explicitly degraded", async () => {
    const runA = fencedRun("run_a", "2026-12-28T01:00:00.000Z");
    let pruned = false;
    const client = seededClient([runA], {
      onQuery: ({ table, tables }) => {
        if (!pruned && table === "engineering_brain_bug_fixes") {
          pruned = true;
          publishNewerAndPrune(tables, "run_a", [
            fencedRun("run_b", "2026-12-28T02:00:00.000Z"),
            fencedRun("run_c", "2026-12-28T03:00:00.000Z"),
          ]);
        }
      },
    });
    const snapshot = await fetchVerifiedRunSnapshot(client, {
      pageSize: 2, includeRecords: true, includeBugFixes: true, optionalBugFixes: true,
    });
    expect(snapshot.status).toBe("complete");
    expect(snapshot.records).toHaveLength(COUNTS.records);
    expect(snapshot.bugFixes).toEqual([]);
    expect(snapshot.bugCatalogStatus).toBe("degraded");
  });
});
