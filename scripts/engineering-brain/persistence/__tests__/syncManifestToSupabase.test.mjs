import { describe, expect, it } from "vitest";
import {
  BRAIN_RUN_RETENTION_KEEP,
  createSupabaseServiceClient,
  findExistingRun,
  manifestToRunRow,
  manifestRecordToRow,
  manifestExcludedToRow,
  bugRecordToRow,
  pruneOldBrainRuns,
  selectRunsToPrune,
  syncManifestToSupabase,
} from "../syncManifestToSupabase.mjs";

// In-memory stand-in for the Supabase client that implements the real query
// semantics the sync relies on -- eq filters, multi-column ordering, range
// pagination, insert, delete().in(), and the on-delete-cascade from
// engineering_brain_runs to its child tables (declared in the persistence
// migrations) -- instead of merely recording calls. `failures` maps
// "<table>:<op>" to an error message to inject.
const BRAIN_CHILD_TABLES = ["engineering_brain_records", "engineering_brain_excluded", "engineering_brain_bug_fixes"];

function fakeSupabaseClient(seed = {}, { failures = {} } = {}) {
  const tables = {
    engineering_brain_runs: [],
    engineering_brain_records: [],
    engineering_brain_excluded: [],
    engineering_brain_bug_fixes: [],
  };
  for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((row) => ({ ...row }));
  const calls = [];
  const touchedTables = new Set();

  function failure(tableName, op) {
    const message = failures[`${tableName}:${op}`];
    return message ? { data: null, error: { message } } : null;
  }

  function from(tableName) {
    touchedTables.add(tableName);
    if (!tables[tableName]) tables[tableName] = [];
    const rows = tables[tableName];
    const filters = [];
    const orders = [];
    let rangeBounds = null;
    const applyFilters = (input) => input.filter((row) => filters.every(([col, val]) => row[col] === val));
    const builder = {
      select: (...args) => { calls.push([tableName, "select", args]); return builder; },
      eq: (col, val) => { filters.push([col, val]); return builder; },
      order: (col, { ascending = true } = {}) => { orders.push([col, ascending]); return builder; },
      range: (fromIdx, toIdx) => { rangeBounds = [fromIdx, toIdx]; return builder; },
      maybeSingle: () => {
        const injected = failure(tableName, "select");
        if (injected) return Promise.resolve(injected);
        const matched = applyFilters(rows);
        return Promise.resolve({ data: matched[0] ?? null, error: null });
      },
      insert: (insertRows) => {
        calls.push([tableName, "insert", insertRows]);
        const injected = failure(tableName, "insert");
        if (injected) return Promise.resolve(injected);
        for (const row of Array.isArray(insertRows) ? insertRows : [insertRows]) {
          const stored = { ...row };
          if (tableName === "engineering_brain_runs" && !stored.created_at) {
            stored.created_at = stored.generated_at;
          }
          rows.push(stored);
        }
        return Promise.resolve({ data: null, error: null });
      },
      delete: () => {
        calls.push([tableName, "delete"]);
        return {
          in: (col, values) => {
            calls.push([tableName, "delete.in", col, values]);
            const injected = failure(tableName, "delete");
            if (injected) return Promise.resolve(injected);
            const deletedIds = new Set(values);
            tables[tableName] = rows.filter((row) => !deletedIds.has(row[col]));
            if (tableName === "engineering_brain_runs") {
              for (const child of BRAIN_CHILD_TABLES) {
                tables[child] = tables[child].filter((row) => !deletedIds.has(row.run_id));
              }
            }
            return Promise.resolve({ data: null, error: null });
          },
        };
      },
      then: (resolve, reject) => {
        const injected = failure(tableName, "select");
        if (injected) return Promise.resolve(injected).then(resolve, reject);
        let matched = applyFilters([...rows]);
        matched.sort((a, b) => {
          for (const [col, ascending] of orders) {
            const cmp = String(a[col] ?? "").localeCompare(String(b[col] ?? ""));
            if (cmp !== 0) return ascending ? cmp : -cmp;
          }
          return 0;
        });
        if (rangeBounds) matched = matched.slice(rangeBounds[0], rangeBounds[1] + 1);
        return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
      },
    };
    return builder;
  }

  return { from, __tables: tables, __calls: calls, __touchedTables: touchedTables };
}

function seedRun(id, generatedAt, extra = {}) {
  return {
    id,
    commit_sha: `sha-${id}`,
    index_content_hash: `hash-${id}`,
    generated_at: generatedAt,
    created_at: generatedAt,
    ...extra,
  };
}

describe("createSupabaseServiceClient", () => {
  it("throws a clear error when required env vars are missing, rather than a confusing SDK error later", () => {
    expect(() => createSupabaseServiceClient({ url: null, serviceRoleKey: null })).toThrow(/NEXT_PUBLIC_SUPABASE_URL/);
  });
});

describe("row mapping (pure functions)", () => {
  it("manifestToRunRow maps every required column", () => {
    const manifest = { commit_sha: "sha1", extractor_version: 2, schema_version: "1.0", index_content_hash: "hash1", generated_at: "2026-01-01T00:00:00.000Z", counts: { indexed_total: 5 } };
    expect(manifestToRunRow(manifest, "run_1")).toEqual({
      id: "run_1", commit_sha: "sha1", extractor_version: 2, schema_version: "1.0",
      index_content_hash: "hash1", generated_at: "2026-01-01T00:00:00.000Z", counts: { indexed_total: 5 },
    });
  });

  it("manifestRecordToRow maps every field including nullable ones", () => {
    const record = { source_path: "a.js", source_type: "application_source_file", symbol_or_section: null, commit_sha: "sha1", content_hash: "h1", authority_level: "current", version: null, details: null };
    expect(manifestRecordToRow(record, "run_1", 0)).toEqual({
      run_id: "run_1", id: "record_0", source_path: "a.js", source_type: "application_source_file",
      symbol_or_section: null, commit_sha: "sha1", content_hash: "h1", content_tokens: null,
      authority_level: "current", version: null, details: null,
    });
  });

  it("manifestRecordToRow carries content_tokens when the record has them", () => {
    const record = { source_path: "a.js", source_type: "application_source_file", symbol_or_section: null, commit_sha: "sha1", content_hash: "h1", content_tokens: ["mortgage", "home"], authority_level: "current", version: null, details: null };
    expect(manifestRecordToRow(record, "run_1", 0).content_tokens).toEqual(["mortgage", "home"]);
  });

  it("manifestExcludedToRow maps path and reason", () => {
    expect(manifestExcludedToRow({ source_path: "a.js", reason: "lockfile" }, "run_1", 0)).toEqual({
      run_id: "run_1", id: "excluded_0", source_path: "a.js", reason: "lockfile",
    });
  });

  it("bugRecordToRow maps every bug-catalog field, defaulting files to []", () => {
    const record = { sha: "abc", date: "2026-09-26T10:00:00+00:00", subject: "fix: x", pr: 448, class: "fix", files: ["src/a.js"] };
    expect(bugRecordToRow(record, "run_1", 0)).toEqual({
      run_id: "run_1", id: "bugfix_0", sha: "abc", date: "2026-09-26T10:00:00+00:00",
      subject: "fix: x", pr: 448, class: "fix", files: ["src/a.js"],
    });
    expect(bugRecordToRow({ sha: "d", date: null, subject: "s", pr: null, class: "revert" }, "run_1", 2).files).toEqual([]);
  });
});

describe("findExistingRun", () => {
  it("returns the run id when a matching commit + index_content_hash already exists", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [seedRun("run_existing", "2026-01-01T00:00:00.000Z", { commit_sha: "sha1", index_content_hash: "hash1" })],
    });
    expect(await findExistingRun(client, { commitSha: "sha1", indexContentHash: "hash1" })).toBe("run_existing");
  });

  it("returns null when no matching run exists", async () => {
    const client = fakeSupabaseClient({ engineering_brain_runs: [seedRun("run_other", "2026-01-01T00:00:00.000Z")] });
    expect(await findExistingRun(client, { commitSha: "sha1", indexContentHash: "hash1" })).toBeNull();
  });

  it("throws with the underlying error message on a query failure", async () => {
    const client = fakeSupabaseClient({}, { failures: { "engineering_brain_runs:select": "connection refused" } });
    await expect(findExistingRun(client, { commitSha: "sha1", indexContentHash: "hash1" }))
      .rejects.toThrow(/connection refused/);
  });
});

describe("selectRunsToPrune (retention selection, fail-safe)", () => {
  const fiveRuns = () => [
    seedRun("run_1", "2026-01-01T00:00:00.000Z"),
    seedRun("run_2", "2026-01-02T00:00:00.000Z"),
    seedRun("run_3", "2026-01-03T00:00:00.000Z"),
    seedRun("run_4", "2026-01-04T00:00:00.000Z"),
    seedRun("run_5", "2026-01-05T00:00:00.000Z"),
  ];

  it("keeps the newest 2 runs and selects every older run for deletion", () => {
    expect(BRAIN_RUN_RETENTION_KEEP).toBe(2);
    expect(selectRunsToPrune(fiveRuns())).toEqual(["run_3", "run_2", "run_1"]);
  });

  it("selects nothing when there are 2 or fewer runs -- the newest is never deleted", () => {
    expect(selectRunsToPrune(fiveRuns().slice(0, 2))).toEqual([]);
    expect(selectRunsToPrune(fiveRuns().slice(0, 1))).toEqual([]);
    expect(selectRunsToPrune([])).toEqual([]);
  });

  it("negative control: refuses keepCount below 2 instead of pruning to/past the newest", () => {
    for (const keepCount of [0, 1, -1, 2.5, NaN]) {
      expect(() => selectRunsToPrune(fiveRuns(), { keepCount })).toThrow(/at least the newest 2/);
    }
  });

  it("protects protectRunId even when it ranks below the keep window", () => {
    expect(selectRunsToPrune(fiveRuns(), { protectRunId: "run_1" })).toEqual(["run_3", "run_2"]);
  });

  it("negative control: refuses when protectRunId is missing from the run list", () => {
    expect(() => selectRunsToPrune(fiveRuns(), { protectRunId: "run_ghost" })).toThrow(/not in the run list/);
  });

  it("negative control: refuses on unparseable generated_at, duplicate ids, or missing ids", () => {
    expect(() => selectRunsToPrune([seedRun("run_bad", "not-a-date"), ...fiveRuns()])).toThrow(/unparseable generated_at/);
    expect(() => selectRunsToPrune([...fiveRuns(), seedRun("run_5", "2026-01-06T00:00:00.000Z")])).toThrow(/duplicate run id/);
    expect(() => selectRunsToPrune([{ generated_at: "2026-01-06T00:00:00.000Z" }, ...fiveRuns()])).toThrow(/has no id/);
  });

  it("breaks generated_at ties by created_at, then id, so the kept pair is deterministic", () => {
    const tied = [
      seedRun("run_a", "2026-01-05T00:00:00.000Z", { created_at: "2026-01-05T01:00:00.000Z" }),
      seedRun("run_b", "2026-01-05T00:00:00.000Z", { created_at: "2026-01-05T02:00:00.000Z" }),
      seedRun("run_c", "2026-01-05T00:00:00.000Z", { created_at: "2026-01-05T02:00:00.000Z" }),
      seedRun("run_old", "2026-01-01T00:00:00.000Z"),
    ];
    // Newest-first: run_c (id tiebreak), run_b, run_a, run_old.
    expect(selectRunsToPrune(tied)).toEqual(["run_a", "run_old"]);
  });
});

describe("pruneOldBrainRuns", () => {
  it("deletes runs beyond the newest 2 and cascades to their child rows only", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_1", "2026-01-01T00:00:00.000Z"),
        seedRun("run_2", "2026-01-02T00:00:00.000Z"),
        seedRun("run_3", "2026-01-03T00:00:00.000Z"),
        seedRun("run_4", "2026-01-04T00:00:00.000Z"),
      ],
      engineering_brain_records: [
        { run_id: "run_1", id: "record_0" }, { run_id: "run_2", id: "record_0" },
        { run_id: "run_3", id: "record_0" }, { run_id: "run_4", id: "record_0" },
      ],
      engineering_brain_excluded: [{ run_id: "run_1", id: "excluded_0" }, { run_id: "run_4", id: "excluded_0" }],
      engineering_brain_bug_fixes: [{ run_id: "run_2", id: "bugfix_0" }, { run_id: "run_4", id: "bugfix_0" }],
      // Tenant/ledger-shaped tables the prune must never touch.
      tenants: [{ id: "tenant_1" }],
      ledger_entries: [{ id: "entry_1" }],
    });
    const result = await pruneOldBrainRuns(client, { protectRunId: "run_4" });
    expect(result.prunedRunIds).toEqual(["run_2", "run_1"]);
    expect(result.keptRunCount).toBe(2);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual(["run_3", "run_4"]);
    expect(client.__tables.engineering_brain_records.map((r) => r.run_id).sort()).toEqual(["run_3", "run_4"]);
    expect(client.__tables.engineering_brain_excluded.map((r) => r.run_id)).toEqual(["run_4"]);
    expect(client.__tables.engineering_brain_bug_fixes.map((r) => r.run_id)).toEqual(["run_4"]);
    expect(client.__tables.tenants).toEqual([{ id: "tenant_1" }]);
    expect(client.__tables.ledger_entries).toEqual([{ id: "entry_1" }]);
    expect([...client.__touchedTables]).toEqual(["engineering_brain_runs"]);
  });

  it("paginates the run list so a backlog larger than one page is fully pruned", async () => {
    const runs = Array.from({ length: 7 }, (_, i) =>
      seedRun(`run_${i + 1}`, `2026-01-0${i + 1}T00:00:00.000Z`));
    const client = fakeSupabaseClient({ engineering_brain_runs: runs });
    const result = await pruneOldBrainRuns(client, { protectRunId: "run_7", pageSize: 2 });
    expect(result.prunedRunIds).toEqual(["run_5", "run_4", "run_3", "run_2", "run_1"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual(["run_6", "run_7"]);
  });

  it("negative control: a list failure deletes nothing", async () => {
    const client = fakeSupabaseClient(
      { engineering_brain_runs: [seedRun("run_1", "2026-01-01T00:00:00.000Z"), seedRun("run_2", "2026-01-02T00:00:00.000Z"), seedRun("run_3", "2026-01-03T00:00:00.000Z")] },
      { failures: { "engineering_brain_runs:select": "list failed" } },
    );
    await expect(pruneOldBrainRuns(client)).rejects.toThrow(/list failed/);
    expect(client.__tables.engineering_brain_runs).toHaveLength(3);
    expect(client.__calls.some((call) => call[1] === "delete")).toBe(false);
  });

  it("propagates a delete failure rather than reporting a prune that did not happen", async () => {
    const client = fakeSupabaseClient(
      { engineering_brain_runs: [seedRun("run_1", "2026-01-01T00:00:00.000Z"), seedRun("run_2", "2026-01-02T00:00:00.000Z"), seedRun("run_3", "2026-01-03T00:00:00.000Z")] },
      { failures: { "engineering_brain_runs:delete": "delete denied" } },
    );
    await expect(pruneOldBrainRuns(client)).rejects.toThrow(/delete denied/);
    expect(client.__tables.engineering_brain_runs).toHaveLength(3);
  });
});

describe("syncManifestToSupabase", () => {
  function sampleManifest(recordCount = 3, generatedAt = "2026-01-01T00:00:00.000Z") {
    return {
      commit_sha: "sha1",
      extractor_version: 2,
      schema_version: "1.0",
      index_content_hash: "hash1",
      generated_at: generatedAt,
      counts: { indexed_total: recordCount },
      records: Array.from({ length: recordCount }, (_, i) => ({
        source_path: `src/lib/file${i}.js`, source_type: "application_source_file", symbol_or_section: null,
        commit_sha: "sha1", content_hash: `h${i}`, authority_level: "current", version: null, details: null,
      })),
      excluded: [{ source_path: "package-lock.json", reason: "lockfile" }],
    };
  }

  it("is idempotent: skips the sync entirely when this exact commit + index_content_hash was already synced", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_existing", "2026-01-01T00:00:00.000Z", { commit_sha: "sha1", index_content_hash: "hash1" }),
        seedRun("run_older", "2025-12-31T00:00:00.000Z"),
      ],
    });
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(), bugCatalogRecords: [] });
    expect(result.skipped).toBe(true);
    expect(result.runId).toBe("run_existing");
    expect(result.prunedRunIds).toEqual([]);
    expect(client.__calls.some((call) => call[1] === "insert")).toBe(false);
    expect(client.__tables.engineering_brain_runs).toHaveLength(2);
  });

  it("prunes the backlog on the skipped path too, but never the existing run it reports", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_existing", "2026-01-01T00:00:00.000Z", { commit_sha: "sha1", index_content_hash: "hash1" }),
        seedRun("run_2", "2026-01-02T00:00:00.000Z"),
        seedRun("run_3", "2026-01-03T00:00:00.000Z"),
        seedRun("run_4", "2026-01-04T00:00:00.000Z"),
      ],
    });
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(), bugCatalogRecords: [] });
    expect(result.skipped).toBe(true);
    // Newest 2 (run_4, run_3) + protected run_existing survive; run_2 is pruned.
    expect(result.prunedRunIds).toEqual(["run_2"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual(["run_3", "run_4", "run_existing"]);
  });

  it("inserts a run row, then every record and excluded row tied to it, and prunes beyond the newest 2", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_oldest", "2025-12-30T00:00:00.000Z"),
        seedRun("run_previous", "2025-12-31T00:00:00.000Z"),
      ],
      engineering_brain_records: [{ run_id: "run_oldest", id: "record_0" }, { run_id: "run_previous", id: "record_0" }],
    });
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(3), bugCatalogRecords: [] });

    expect(result.skipped).toBe(false);
    expect(result.recordCount).toBe(3);
    expect(result.excludedCount).toBe(1);
    expect(result.prunedRunIds).toEqual(["run_oldest"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual([result.runId, "run_previous"].sort());
    const newRecords = client.__tables.engineering_brain_records.filter((r) => r.run_id === result.runId);
    expect(newRecords).toHaveLength(3);
    // The pruned run's records cascaded away; the kept previous run's remain.
    expect(client.__tables.engineering_brain_records.some((r) => r.run_id === "run_oldest")).toBe(false);
    expect(client.__tables.engineering_brain_records.some((r) => r.run_id === "run_previous")).toBe(true);
  });

  it("never prunes the just-synced run, even when its manifest is older than the kept window", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_ancient", "2025-01-01T00:00:00.000Z"),
        seedRun("run_2", "2026-01-02T00:00:00.000Z"),
        seedRun("run_3", "2026-01-03T00:00:00.000Z"),
      ],
    });
    const result = await syncManifestToSupabase({
      supabaseClient: client,
      manifest: sampleManifest(1, "2025-06-01T00:00:00.000Z"),
      bugCatalogRecords: [],
    });
    expect(result.prunedRunIds).toEqual(["run_ancient"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id)).toContain(result.runId);
    expect(client.__tables.engineering_brain_runs).toHaveLength(3);
  });

  it("batches record inserts rather than sending everything in one call for a large manifest", async () => {
    const client = fakeSupabaseClient({});
    await syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(1200), bugCatalogRecords: [] });
    const insertCalls = client.__calls.filter((call) => call[0] === "engineering_brain_records" && call[1] === "insert");
    expect(insertCalls.length).toBeGreaterThan(1);
    expect(insertCalls.every((call) => call[2].length <= 500)).toBe(true);
    expect(insertCalls.reduce((sum, call) => sum + call[2].length, 0)).toBe(1200);
  });

  it("propagates a record-insert failure and does not prune after a partial sync", async () => {
    const client = fakeSupabaseClient(
      {
        engineering_brain_runs: [
          seedRun("run_1", "2025-12-29T00:00:00.000Z"),
          seedRun("run_2", "2025-12-30T00:00:00.000Z"),
          seedRun("run_3", "2025-12-31T00:00:00.000Z"),
        ],
      },
      { failures: { "engineering_brain_records:insert": "insert failed" } },
    );
    await expect(syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(3), bugCatalogRecords: [] }))
      .rejects.toThrow(/insert failed/);
    expect(client.__calls.some((call) => call[1] === "delete")).toBe(false);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id)).toContain("run_1");
  });

  it("writes injected bug-catalog records to engineering_brain_bug_fixes tied to the run", async () => {
    const client = fakeSupabaseClient({});
    const bugCatalogRecords = [
      { sha: "aaa", date: "2026-09-26T10:00:00+00:00", subject: "fix: ledger", pr: 100, class: "fix", files: ["src/a.js"] },
      { sha: "bbb", date: "2026-09-27T10:00:00+00:00", subject: "Revert \"feat: x\"", pr: null, class: "revert", files: [] },
    ];
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(1), bugCatalogRecords });

    expect(result.bugFixCount).toBe(2);
    expect(client.__tables.engineering_brain_bug_fixes).toHaveLength(2);
    expect(client.__tables.engineering_brain_bug_fixes[0]).toMatchObject({ run_id: result.runId, id: "bugfix_0", sha: "aaa", pr: 100, class: "fix" });
    expect(client.__tables.engineering_brain_bug_fixes[1]).toMatchObject({ run_id: result.runId, id: "bugfix_1", sha: "bbb", pr: null, class: "revert" });
  });

  it("propagates a bug-fix insert failure rather than silently reporting partial success", async () => {
    const client = fakeSupabaseClient({}, { failures: { "engineering_brain_bug_fixes:insert": "bug insert failed" } });
    await expect(syncManifestToSupabase({
      supabaseClient: client,
      manifest: sampleManifest(1),
      bugCatalogRecords: [{ sha: "aaa", date: null, subject: "fix: x", pr: null, class: "fix", files: [] }],
    })).rejects.toThrow(/bug insert failed/);
    expect(client.__calls.some((call) => call[1] === "delete")).toBe(false);
  });

  it("fails loudly when the prune fails after a successful insert, so the quota cannot regrow silently", async () => {
    const client = fakeSupabaseClient(
      {
        engineering_brain_runs: [
          seedRun("run_1", "2025-12-30T00:00:00.000Z"),
          seedRun("run_2", "2025-12-31T00:00:00.000Z"),
        ],
      },
      { failures: { "engineering_brain_runs:delete": "delete denied" } },
    );
    await expect(syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(1), bugCatalogRecords: [] }))
      .rejects.toThrow(/delete denied/);
    // The new run was still synced; a re-sync skips the insert and retries the prune.
    expect(client.__tables.engineering_brain_runs).toHaveLength(3);
    expect(client.__tables.engineering_brain_records).toHaveLength(1);
  });
});
