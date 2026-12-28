import { describe, expect, it } from "vitest";
import {
  BRAIN_RUN_RETENTION_KEEP,
  createSupabaseServiceClient,
  findExistingRun,
  findExistingRunRecord,
  manifestToRunRow,
  manifestRecordToRow,
  manifestExcludedToRow,
  bugRecordToRow,
  publishAndPruneBrainRun,
  syncManifestToSupabase,
  computeChildContentDigest,
  computeBugCatalogDigest,
  pgJsonbText,
} from "../syncManifestToSupabase.mjs";

// In-memory stand-in for the Supabase client that implements the real semantics the sync relies
// on instead of merely recording calls:
// - eq/is filters, multi-column ordering, range pagination, maybeSingle;
// - insert with the runs unique (commit_sha, index_content_hash) constraint and child primary
//   keys (run_id, id), surfacing Postgres 23505 unique violations;
// - upsert on conflict (run_id, id), update().eq().is().select(), delete().eq().in();
// - on-delete-cascade from engineering_brain_runs to its child tables;
// - the engineering_brain_publish_and_prune RPC as migrations 20261228150000 + 20261228210000
//   define it: keep_count < 2 refused, expected counts + source identity required for new
//   publication, child counts AND recomputed content digest verified before completed_at is
//   stamped, every other complete run re-verified before any prune, only complete runs
//   ranked/counted/deleted, published run protected, publication+prune serialized (a mutex
//   stands in for the advisory lock);
// - the 20261228210000 publish fence: child insert/upsert/delete against a published run is
//   refused with BRAIN_PUBLISHED_IMMUTABLE, and run identity cannot be rebound once claimed.
//   (The SQL triggers/locks themselves are proven against real Postgres separately; this fake
//   models their observable contract for the JS interleavings.)
// `failures` maps "<table>:<op>" (or "rpc:engineering_brain_publish_and_prune") to an error
// message to inject; it is exposed as __failures so a test can fail one attempt and then retry
// the exact same sync. `hooks.beforeRpc` / `hooks.beforeInsert` let a test interleave a second
// sync at a deterministic point.
const BRAIN_CHILD_TABLES = ["engineering_brain_records", "engineering_brain_excluded", "engineering_brain_bug_fixes"];

function fakeSupabaseClient(seed = {}, { failures = {}, hooks = {} } = {}) {
  const tables = {
    engineering_brain_runs: [],
    engineering_brain_records: [],
    engineering_brain_excluded: [],
    engineering_brain_bug_fixes: [],
  };
  for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((row) => ({ ...row }));
  const calls = [];
  const touchedTables = new Set();
  let rpcQueue = Promise.resolve();

  function failure(tableName, op) {
    const message = failures[`${tableName}:${op}`];
    return message ? { data: null, error: { message } } : null;
  }

  function uniqueViolation(tableName, detail) {
    return { data: null, error: { code: "23505", message: `duplicate key value violates unique constraint "${tableName}_pkey" (${detail})` } };
  }

  function publishedFenceError(tableName, rowsInput) {
    if (!BRAIN_CHILD_TABLES.includes(tableName)) return null;
    const batch = Array.isArray(rowsInput) ? rowsInput : [rowsInput];
    for (const row of batch) {
      const parent = tables.engineering_brain_runs.find((r) => r.id === row.run_id);
      if (parent?.completed_at) {
        return { data: null, error: { message: `BRAIN_PUBLISHED_IMMUTABLE: run ${row.run_id} is published complete; its ${tableName} rows can no longer be inserted, updated, or deleted` } };
      }
    }
    return null;
  }

  function insertRows(tableName, insertRowsInput) {
    const rows = tables[tableName];
    const batch = Array.isArray(insertRowsInput) ? insertRowsInput : [insertRowsInput];
    // Validate the whole batch first, like a single Postgres INSERT statement.
    for (const row of batch) {
      if (tableName === "engineering_brain_runs") {
        if (rows.some((r) => r.id === row.id)) return uniqueViolation(tableName, `id=${row.id}`);
        if (rows.some((r) => r.commit_sha === row.commit_sha && r.index_content_hash === row.index_content_hash)) {
          return uniqueViolation(tableName, `commit_sha=${row.commit_sha}`);
        }
      } else if (BRAIN_CHILD_TABLES.includes(tableName)) {
        if (rows.some((r) => r.run_id === row.run_id && r.id === row.id)) return uniqueViolation(tableName, `run_id=${row.run_id}, id=${row.id}`);
        if (batch.filter((r) => r.run_id === row.run_id && r.id === row.id).length > 1) return uniqueViolation(tableName, `run_id=${row.run_id}, id=${row.id}`);
      }
    }
    for (const row of batch) {
      const stored = { ...row };
      if (tableName === "engineering_brain_runs" && !stored.created_at) stored.created_at = stored.generated_at;
      rows.push(stored);
    }
    return { data: null, error: null };
  }

  function publishAndPrune({ p_run_id, p_keep_count }) {
    if (!Number.isInteger(p_keep_count) || p_keep_count < 2) {
      return { data: null, error: { message: `BRAIN_INVALID_KEEP_COUNT: refusing brain-sync retention prune with keep_count ${p_keep_count}: at least the newest 2 complete runs must be kept` } };
    }
    const run = tables.engineering_brain_runs.find((r) => r.id === p_run_id);
    if (!run) return { data: null, error: { message: `BRAIN_RUN_NOT_FOUND: no engineering_brain_runs row ${p_run_id}` } };
    if (run.expected_record_count == null || run.expected_excluded_count == null || run.expected_bug_fix_count == null) {
      return { data: null, error: { message: `BRAIN_EXPECTED_COUNTS_MISSING: run ${p_run_id} has no expected child counts; refusing to publish or prune` } };
    }
    const counts = {
      records: tables.engineering_brain_records.filter((r) => r.run_id === p_run_id).length,
      excluded: tables.engineering_brain_excluded.filter((r) => r.run_id === p_run_id).length,
      bugFixes: tables.engineering_brain_bug_fixes.filter((r) => r.run_id === p_run_id).length,
    };
    if (counts.records !== run.expected_record_count || counts.excluded !== run.expected_excluded_count || counts.bugFixes !== run.expected_bug_fix_count) {
      return { data: null, error: { message: `BRAIN_INCOMPLETE_RUN: run ${p_run_id} child counts records ${counts.records}/${run.expected_record_count}, excluded ${counts.excluded}/${run.expected_excluded_count}, bug_fixes ${counts.bugFixes}/${run.expected_bug_fix_count} do not match expected; refusing to publish or prune` } };
    }
    if (!run.completed_at && !run.child_content_digest) {
      return { data: null, error: { message: `BRAIN_IDENTITY_MISSING: run ${p_run_id} has no child content digest; refusing to publish or prune unbound content` } };
    }
    const digestOf = (candidate) => computeChildContentDigest({
      commitSha: candidate.commit_sha,
      indexContentHash: candidate.index_content_hash,
      bugCatalogHead: candidate.bug_catalog_head ?? null,
      recordRows: tables.engineering_brain_records.filter((r) => r.run_id === candidate.id),
      excludedRows: tables.engineering_brain_excluded.filter((r) => r.run_id === candidate.id),
      bugRows: tables.engineering_brain_bug_fixes.filter((r) => r.run_id === candidate.id),
    });
    if (run.child_content_digest && digestOf(run) !== run.child_content_digest) {
      return { data: null, error: { message: `BRAIN_CONTENT_DIGEST_MISMATCH: run ${p_run_id} stored child content does not match its claimed identity digest; refusing to publish or prune` } };
    }
    for (const other of tables.engineering_brain_runs) {
      if (!other.completed_at || other.id === p_run_id) continue;
      const otherCounts = {
        records: tables.engineering_brain_records.filter((r) => r.run_id === other.id).length,
        excluded: tables.engineering_brain_excluded.filter((r) => r.run_id === other.id).length,
        bugFixes: tables.engineering_brain_bug_fixes.filter((r) => r.run_id === other.id).length,
      };
      if (other.expected_record_count == null || other.expected_excluded_count == null || other.expected_bug_fix_count == null
        || otherCounts.records !== other.expected_record_count
        || otherCounts.excluded !== other.expected_excluded_count
        || otherCounts.bugFixes !== other.expected_bug_fix_count
        || (other.child_content_digest && digestOf(other) !== other.child_content_digest)) {
        return { data: null, error: { message: `BRAIN_COMPLETE_RUN_INVALID: complete run ${other.id} fails count/digest re-verification; refusing to publish or prune until an operator repairs it` } };
      }
    }
    if (!run.completed_at) run.completed_at = new Date().toISOString();
    const completeNewestFirst = tables.engineering_brain_runs
      .filter((r) => r.completed_at)
      .sort((a, b) =>
        String(b.generated_at).localeCompare(String(a.generated_at))
        || String(b.created_at).localeCompare(String(a.created_at))
        || String(b.id).localeCompare(String(a.id)));
    const keepIds = new Set(completeNewestFirst.slice(0, p_keep_count).map((r) => r.id));
    keepIds.add(p_run_id);
    const prunedIds = completeNewestFirst.filter((r) => !keepIds.has(r.id)).map((r) => r.id).sort();
    const prunedSet = new Set(prunedIds);
    tables.engineering_brain_runs = tables.engineering_brain_runs.filter((r) => !prunedSet.has(r.id));
    for (const child of BRAIN_CHILD_TABLES) {
      tables[child] = tables[child].filter((row) => !prunedSet.has(row.run_id));
    }
    return {
      data: {
        run_id: p_run_id,
        pruned_run_ids: prunedIds,
        kept_complete_count: tables.engineering_brain_runs.filter((r) => r.completed_at).length,
      },
      error: null,
    };
  }

  function from(tableName) {
    touchedTables.add(tableName);
    if (!tables[tableName]) tables[tableName] = [];
    const filters = [];
    const orders = [];
    let rangeBounds = null;
    let updateValues = null;
    let orFilter = null;
  const applyFilters = (input) => input.filter((row) =>
    filters.every(([col, val]) => (val === null ? row[col] == null : row[col] === val))
    && (!orFilter || orFilter(row)));
    const builder = {
      select: (...args) => { calls.push([tableName, "select", args]); return builder; },
      eq: (col, val) => { filters.push([col, val]); return builder; },
      is: (col, val) => { filters.push([col, val]); return builder; },
      or: (expression) => {
        // Only the identity-claim shape the sync uses:
        // "child_content_digest.is.null,child_content_digest.eq.<hex>"
        const match = /^child_content_digest\.is\.null,child_content_digest\.eq\.([0-9a-f]{32})$/.exec(expression);
        if (!match) throw new Error(`fake client: unsupported or() expression ${expression}`);
        orFilter = (row) => row.child_content_digest == null || row.child_content_digest === match[1];
        return builder;
      },
      order: (col, { ascending = true } = {}) => { orders.push([col, ascending]); return builder; },
      range: (fromIdx, toIdx) => { rangeBounds = [fromIdx, toIdx]; return builder; },
      maybeSingle: () => {
        const injected = failure(tableName, "select");
        if (injected) return Promise.resolve(injected);
        const matched = applyFilters(tables[tableName]);
        return Promise.resolve({ data: matched[0] ? { ...matched[0] } : null, error: null });
      },
      insert: async (insertRowsInput) => {
        calls.push([tableName, "insert", insertRowsInput]);
        if (hooks.beforeInsert) await hooks.beforeInsert(tableName, insertRowsInput);
        const injected = failure(tableName, "insert");
        if (injected) return injected;
        const fenced = publishedFenceError(tableName, insertRowsInput);
        if (fenced) return fenced;
        return insertRows(tableName, insertRowsInput);
      },
      upsert: (upsertRows, options) => {
        calls.push([tableName, "upsert", upsertRows, options]);
        const injected = failure(tableName, "upsert") || failure(tableName, "insert");
        if (injected) return Promise.resolve(injected);
        const fenced = publishedFenceError(tableName, upsertRows);
        if (fenced) return Promise.resolve(fenced);
        for (const row of Array.isArray(upsertRows) ? upsertRows : [upsertRows]) {
          const existingIdx = tables[tableName].findIndex((r) => r.run_id === row.run_id && r.id === row.id);
          if (existingIdx >= 0) tables[tableName][existingIdx] = { ...tables[tableName][existingIdx], ...row };
          else tables[tableName].push({ ...row });
        }
        return Promise.resolve({ data: null, error: null });
      },
      update: (values) => {
        calls.push([tableName, "update", values]);
        updateValues = values;
        return builder;
      },
      delete: () => {
        calls.push([tableName, "delete"]);
        return {
          eq: (col, val) => { filters.push([col, val]); return builder.__deleteChain(); },
          in: (col, values) => builder.__deleteIn(col, values),
        };
      },
      __deleteChain: () => ({
        in: (col, values) => builder.__deleteIn(col, values),
      }),
      __deleteIn: (col, values) => {
        calls.push([tableName, "delete.in", col, values]);
        const injected = failure(tableName, "delete");
        if (injected) return Promise.resolve(injected);
        if (BRAIN_CHILD_TABLES.includes(tableName)) {
          const runFilter = filters.find(([c]) => c === "run_id");
          const parent = runFilter && tables.engineering_brain_runs.find((r) => r.id === runFilter[1]);
          if (parent?.completed_at) {
            return Promise.resolve({ data: null, error: { message: `BRAIN_PUBLISHED_IMMUTABLE: run ${parent.id} is published complete; its ${tableName} rows can no longer be inserted, updated, or deleted` } });
          }
        }
        const deletedIds = new Set(values);
        const before = tables[tableName];
        tables[tableName] = before.filter((row) => !(deletedIds.has(row[col]) && filters.every(([c, v]) => row[c] === v)));
        if (tableName === "engineering_brain_runs") {
          const deletedRunIds = new Set(before.filter((row) => !tables[tableName].includes(row)).map((row) => row.id));
          for (const child of BRAIN_CHILD_TABLES) {
            tables[child] = tables[child].filter((row) => !deletedRunIds.has(row.run_id));
          }
        }
        return Promise.resolve({ data: null, error: null });
      },
      then: (resolve, reject) => {
        if (updateValues) {
          const injected = failure(tableName, "update");
          if (injected) return Promise.resolve(injected).then(resolve, reject);
          const matched = applyFilters(tables[tableName]);
          if (tableName === "engineering_brain_runs") {
            for (const row of matched) {
              const identityChange = ["child_content_digest", "bug_catalog_digest", "bug_catalog_head"]
                .some((col) => col in updateValues && row[col] != null && updateValues[col] !== row[col]);
              if (identityChange) {
                return Promise.resolve({ data: null, error: { message: `BRAIN_IDENTITY_MISMATCH: run ${row.id} is already claimed by different child content; refusing to rebind its identity` } }).then(resolve, reject);
              }
            }
          }
          for (const row of matched) Object.assign(row, updateValues);
          return Promise.resolve({ data: matched.map((row) => ({ id: row.id })), error: null }).then(resolve, reject);
        }
        const injected = failure(tableName, "select");
        if (injected) return Promise.resolve(injected).then(resolve, reject);
        let matched = applyFilters([...tables[tableName]]);
        matched.sort((a, b) => {
          for (const [col, ascending] of orders) {
            const cmp = String(a[col] ?? "").localeCompare(String(b[col] ?? ""));
            if (cmp !== 0) return ascending ? cmp : -cmp;
          }
          return 0;
        });
        if (rangeBounds) matched = matched.slice(rangeBounds[0], rangeBounds[1] + 1);
        return Promise.resolve({ data: matched.map((row) => ({ ...row })), error: null }).then(resolve, reject);
      },
    };
    return builder;
  }

  async function rpc(name, args) {
    calls.push(["rpc", name, args]);
    touchedTables.add("rpc");
    // The hook runs before the serialized section, like a sync that has not yet entered the
    // publish transaction: gating one sync here must not block another sync's publication.
    if (hooks.beforeRpc) await hooks.beforeRpc(name, args);
    const run = async () => {
      const injected = failure("rpc", name);
      if (injected) return injected;
      if (name !== "engineering_brain_publish_and_prune") {
        return { data: null, error: { message: `function ${name} does not exist` } };
      }
      return publishAndPrune(args);
    };
    // Serialize like the advisory xact lock in SQL.
    const result = rpcQueue.then(run, run);
    rpcQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  return { from, rpc, __tables: tables, __calls: calls, __touchedTables: touchedTables, __failures: failures };
}

// A complete, published run by default (completed_at stamped, expected counts matching one
// seeded record / no excluded / no bug fixes). Pass complete:false for a partial parent and
// legacy:true for a pre-migration row with no marker and no expected counts.
function seedRun(id, generatedAt, extra = {}) {
  const { complete = true, legacy = false, ...rest } = extra;
  return {
    id,
    commit_sha: `sha-${id}`,
    index_content_hash: `hash-${id}`,
    generated_at: generatedAt,
    created_at: generatedAt,
    completed_at: complete && !legacy ? generatedAt : null,
    expected_record_count: legacy ? null : 1,
    expected_excluded_count: legacy ? null : 0,
    expected_bug_fix_count: legacy ? null : 0,
    child_content_digest: null,
    bug_catalog_digest: null,
    bug_catalog_head: null,
    ...rest,
  };
}

function seedRecord(runId, index = 0, extra = {}) {
  return { run_id: runId, id: `record_${index}`, source_path: `src/${runId}.js`, ...extra };
}

describe("createSupabaseServiceClient", () => {
  it("throws a clear error when required env vars are missing, rather than a confusing SDK error later", () => {
    expect(() => createSupabaseServiceClient({ url: null, serviceRoleKey: null })).toThrow(/NEXT_PUBLIC_SUPABASE_URL/);
  });
});

describe("row mapping (pure functions)", () => {
  it("manifestToRunRow maps every required column, stamps expected counts + source identity, and starts unpublished", () => {
    const manifest = { commit_sha: "sha1", extractor_version: 2, schema_version: "1.0", index_content_hash: "hash1", generated_at: "2026-01-01T00:00:00.000Z", counts: { indexed_total: 5 } };
    const identity = { childContentDigest: "a".repeat(32), bugCatalogDigest: "b".repeat(32), bugCatalogHead: "headsha" };
    expect(manifestToRunRow(manifest, "run_1", { recordCount: 5, excludedCount: 2, bugFixCount: 3 }, identity)).toEqual({
      id: "run_1", commit_sha: "sha1", extractor_version: 2, schema_version: "1.0",
      index_content_hash: "hash1", generated_at: "2026-01-01T00:00:00.000Z", counts: { indexed_total: 5 },
      completed_at: null, expected_record_count: 5, expected_excluded_count: 2, expected_bug_fix_count: 3,
      child_content_digest: "a".repeat(32), bug_catalog_digest: "b".repeat(32), bug_catalog_head: "headsha",
    });
  });

  it("negative control: manifestToRunRow refuses missing or invalid expected counts", () => {
    const manifest = { commit_sha: "sha1", extractor_version: 2, schema_version: "1.0", index_content_hash: "hash1", generated_at: "2026-01-01T00:00:00.000Z", counts: {} };
    const identity = { childContentDigest: "a".repeat(32), bugCatalogDigest: "b".repeat(32), bugCatalogHead: null };
    for (const bad of [undefined, null, {}, { recordCount: -1, excludedCount: 0, bugFixCount: 0 }, { recordCount: 1.5, excludedCount: 0, bugFixCount: 0 }]) {
      expect(() => manifestToRunRow(manifest, "run_1", bad, identity)).toThrow(/expected child counts/);
    }
  });

  it("negative control: manifestToRunRow refuses missing or malformed source identity", () => {
    const manifest = { commit_sha: "sha1", extractor_version: 2, schema_version: "1.0", index_content_hash: "hash1", generated_at: "2026-01-01T00:00:00.000Z", counts: {} };
    const counts = { recordCount: 5, excludedCount: 2, bugFixCount: 3 };
    for (const bad of [undefined, null, {}, { childContentDigest: "nope", bugCatalogDigest: "b".repeat(32) }, { childContentDigest: "a".repeat(32) }]) {
      expect(() => manifestToRunRow(manifest, "run_1", counts, bad)).toThrow(/source identity/);
    }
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

describe("findExistingRun / findExistingRunRecord", () => {
  it("returns the run id when a matching commit + index_content_hash already exists", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [seedRun("run_existing", "2026-01-01T00:00:00.000Z", { commit_sha: "sha1", index_content_hash: "hash1" })],
    });
    expect(await findExistingRun(client, { commitSha: "sha1", indexContentHash: "hash1" })).toBe("run_existing");
  });

  it("returns null when no matching run exists", async () => {
    const client = fakeSupabaseClient({ engineering_brain_runs: [seedRun("run_other", "2026-01-01T00:00:00.000Z")] });
    expect(await findExistingRun(client, { commitSha: "sha1", indexContentHash: "hash1" })).toBeNull();
    expect(await findExistingRunRecord(client, { commitSha: "sha1", indexContentHash: "hash1" })).toBeNull();
  });

  it("findExistingRunRecord exposes the completion marker so a partial parent is distinguishable", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [seedRun("run_partial", "2026-01-01T00:00:00.000Z", { commit_sha: "sha1", index_content_hash: "hash1", complete: false })],
    });
    const record = await findExistingRunRecord(client, { commitSha: "sha1", indexContentHash: "hash1" });
    expect(record.id).toBe("run_partial");
    expect(record.completed_at).toBeNull();
    expect(record.expected_record_count).toBe(1);
  });

  it("throws with the underlying error message on a query failure", async () => {
    const client = fakeSupabaseClient({}, { failures: { "engineering_brain_runs:select": "connection refused" } });
    await expect(findExistingRun(client, { commitSha: "sha1", indexContentHash: "hash1" }))
      .rejects.toThrow(/connection refused/);
  });
});

describe("publishAndPruneBrainRun (atomic publication + complete-only retention)", () => {
  it("keeps the newest 2 complete runs, deletes older complete runs, and cascades their children", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_1", "2026-01-01T00:00:00.000Z"),
        seedRun("run_2", "2026-01-02T00:00:00.000Z"),
        seedRun("run_3", "2026-01-03T00:00:00.000Z"),
        seedRun("run_4", "2026-01-04T00:00:00.000Z"),
      ],
      engineering_brain_records: [seedRecord("run_1"), seedRecord("run_2"), seedRecord("run_3"), seedRecord("run_4")],
      tenants: [{ id: "tenant_1" }],
      ledger_entries: [{ id: "entry_1" }],
    });
    expect(BRAIN_RUN_RETENTION_KEEP).toBe(2);
    const result = await publishAndPruneBrainRun(client, { runId: "run_4" });
    expect(result.prunedRunIds).toEqual(["run_1", "run_2"]);
    expect(result.keptCompleteCount).toBe(2);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual(["run_3", "run_4"]);
    expect(client.__tables.engineering_brain_records.map((r) => r.run_id).sort()).toEqual(["run_3", "run_4"]);
    expect(client.__tables.tenants).toEqual([{ id: "tenant_1" }]);
    expect(client.__tables.ledger_entries).toEqual([{ id: "entry_1" }]);
  });

  it("negative control: an incomplete newest parent neither counts toward keep nor is deleted", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        seedRun("run_c", "2026-01-03T00:00:00.000Z"),
        // In-progress parent from a concurrent sync: newest, but unpublished.
        seedRun("run_in_progress", "2026-01-04T00:00:00.000Z", { complete: false, expected_record_count: 500 }),
      ],
      engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b"), seedRecord("run_c"), seedRecord("run_in_progress")],
    });
    const result = await publishAndPruneBrainRun(client, { runId: "run_c" });
    // Complete ranking is c, b, a: keep c+b, delete a. The in-progress run is untouched and
    // did not displace run_b from the keep window.
    expect(result.prunedRunIds).toEqual(["run_a"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual(["run_b", "run_c", "run_in_progress"]);
    expect(client.__tables.engineering_brain_records.some((r) => r.run_id === "run_in_progress")).toBe(true);
  });

  it("negative control: legacy unverified runs neither count toward keep nor are pruned", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_legacy", "2025-12-01T00:00:00.000Z", { legacy: true }),
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        seedRun("run_c", "2026-01-03T00:00:00.000Z"),
      ],
      engineering_brain_records: [seedRecord("run_legacy"), seedRecord("run_a"), seedRecord("run_b"), seedRecord("run_c")],
    });
    const result = await publishAndPruneBrainRun(client, { runId: "run_c" });
    expect(result.prunedRunIds).toEqual(["run_a"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual(["run_b", "run_c", "run_legacy"]);
  });

  it("protects the just-published run even when it ranks below the keep window", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_old", "2025-06-01T00:00:00.000Z"),
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        seedRun("run_c", "2026-01-03T00:00:00.000Z"),
      ],
      engineering_brain_records: [seedRecord("run_old"), seedRecord("run_a"), seedRecord("run_b"), seedRecord("run_c")],
    });
    const result = await publishAndPruneBrainRun(client, { runId: "run_old" });
    expect(result.prunedRunIds).toEqual(["run_a"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual(["run_b", "run_c", "run_old"]);
  });

  it("negative control: refuses keepCount below 2 before any RPC call", async () => {
    const client = fakeSupabaseClient({ engineering_brain_runs: [seedRun("run_1", "2026-01-01T00:00:00.000Z")] });
    for (const keepCount of [0, 1, -1, 2.5, NaN]) {
      await expect(publishAndPruneBrainRun(client, { runId: "run_1", keepCount })).rejects.toThrow(/at least the newest 2 complete/);
    }
    expect(client.__calls.some((call) => call[0] === "rpc")).toBe(false);
  });

  it("negative control: count mismatch refuses publication and deletes nothing", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        seedRun("run_partial", "2026-01-03T00:00:00.000Z", { complete: false, expected_record_count: 3 }),
      ],
      engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b"), seedRecord("run_partial", 0)],
    });
    await expect(publishAndPruneBrainRun(client, { runId: "run_partial" })).rejects.toThrow(/BRAIN_INCOMPLETE_RUN/);
    expect(client.__tables.engineering_brain_runs).toHaveLength(3);
    expect(client.__tables.engineering_brain_runs.find((r) => r.id === "run_partial").completed_at).toBeNull();
  });

  it("negative control: missing expected counts (legacy) refuse publication and delete nothing", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        seedRun("run_legacy", "2026-01-03T00:00:00.000Z", { legacy: true }),
      ],
      engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b"), seedRecord("run_legacy")],
    });
    await expect(publishAndPruneBrainRun(client, { runId: "run_legacy" })).rejects.toThrow(/BRAIN_EXPECTED_COUNTS_MISSING/);
    expect(client.__tables.engineering_brain_runs).toHaveLength(3);
  });
});

describe("syncManifestToSupabase", () => {
  function sampleManifest(recordCount = 3, generatedAt = "2026-01-04T00:00:00.000Z", extra = {}) {
    return {
      commit_sha: "sha1",
      extractor_version: 2,
      schema_version: "1.0",
      index_content_hash: "hash1",
      generated_at: generatedAt,
      counts: { indexed_total: recordCount, excluded_total: 1 },
      records: Array.from({ length: recordCount }, (_, i) => ({
        source_path: `src/lib/file${i}.js`, source_type: "application_source_file", symbol_or_section: null,
        commit_sha: "sha1", content_hash: `h${i}`, authority_level: "current", version: null, details: null,
      })),
      excluded: [{ source_path: "package-lock.json", reason: "lockfile" }],
      ...extra,
    };
  }

  it("is idempotent: skips a published-complete run, writing no children", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_existing", "2026-01-04T00:00:00.000Z", {
          commit_sha: "sha1", index_content_hash: "hash1",
          expected_record_count: 3, expected_excluded_count: 1, expected_bug_fix_count: 0,
        }),
        seedRun("run_older", "2026-01-03T00:00:00.000Z"),
      ],
      engineering_brain_records: [seedRecord("run_existing", 0), seedRecord("run_existing", 1), seedRecord("run_existing", 2), seedRecord("run_older")],
      engineering_brain_excluded: [{ run_id: "run_existing", id: "excluded_0", source_path: "package-lock.json", reason: "lockfile" }],
    });
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(), bugCatalogRecords: [] });
    expect(result.skipped).toBe(true);
    expect(result.repaired).toBe(false);
    expect(result.runId).toBe("run_existing");
    expect(result.prunedRunIds).toEqual([]);
    expect(client.__calls.some((call) => call[1] === "insert" || call[1] === "upsert")).toBe(false);
    expect(client.__tables.engineering_brain_runs).toHaveLength(2);
  });

  it("prunes the complete backlog on the skipped path too, but never the run it reports or incomplete runs", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_existing", "2026-01-01T00:00:00.000Z", {
          commit_sha: "sha1", index_content_hash: "hash1",
          expected_record_count: 3, expected_excluded_count: 1, expected_bug_fix_count: 0,
        }),
        seedRun("run_2", "2026-01-02T00:00:00.000Z"),
        seedRun("run_3", "2026-01-03T00:00:00.000Z"),
        seedRun("run_4", "2026-01-04T00:00:00.000Z"),
        seedRun("run_partial", "2026-01-05T00:00:00.000Z", { complete: false, expected_record_count: 99 }),
      ],
      engineering_brain_records: [
        seedRecord("run_existing", 0), seedRecord("run_existing", 1), seedRecord("run_existing", 2),
        seedRecord("run_2"), seedRecord("run_3"), seedRecord("run_4"), seedRecord("run_partial"),
      ],
      engineering_brain_excluded: [{ run_id: "run_existing", id: "excluded_0", source_path: "package-lock.json", reason: "lockfile" }],
    });
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(3, "2026-01-01T00:00:00.000Z"), bugCatalogRecords: [] });
    expect(result.skipped).toBe(true);
    // Newest 2 complete (run_4, run_3) + protected run_existing survive; run_2 pruned;
    // the incomplete newest parent neither counts nor is deleted.
    expect(result.prunedRunIds).toEqual(["run_2"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort())
      .toEqual(["run_3", "run_4", "run_existing", "run_partial"]);
  });

  it("inserts an unpublished parent with expected counts, writes children, publishes, and prunes beyond the newest 2 complete", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_oldest", "2026-01-01T00:00:00.000Z"),
        seedRun("run_previous", "2026-01-02T00:00:00.000Z"),
      ],
      engineering_brain_records: [seedRecord("run_oldest"), seedRecord("run_previous")],
    });
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest: sampleManifest(3), bugCatalogRecords: [] });

    expect(result.skipped).toBe(false);
    expect(result.repaired).toBe(false);
    expect(result.recordCount).toBe(3);
    expect(result.excludedCount).toBe(1);
    expect(result.prunedRunIds).toEqual(["run_oldest"]);
    const newRun = client.__tables.engineering_brain_runs.find((r) => r.id === result.runId);
    expect(newRun.completed_at).toBeTruthy();
    expect(newRun.expected_record_count).toBe(3);
    expect(newRun.expected_excluded_count).toBe(1);
    expect(newRun.expected_bug_fix_count).toBe(0);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual([result.runId, "run_previous"].sort());
    expect(client.__tables.engineering_brain_records.filter((r) => r.run_id === result.runId)).toHaveLength(3);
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
      engineering_brain_records: [seedRecord("run_ancient"), seedRecord("run_2"), seedRecord("run_3")],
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

  it("#927 repro: interrupted child insert + exact retry repairs and never deletes the older complete snapshot", async () => {
    const client = fakeSupabaseClient(
      {
        engineering_brain_runs: [
          seedRun("run_a", "2026-01-01T00:00:00.000Z"),
          seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        ],
        engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b")],
      },
      { failures: { "engineering_brain_records:insert": "insert failed" } },
    );
    const manifest = sampleManifest(3, "2026-01-03T00:00:00.000Z");

    // First attempt: parent inserted, first child batch fails.
    await expect(syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords: [] }))
      .rejects.toThrow(/insert failed/);
    const partial = client.__tables.engineering_brain_runs.find((r) => r.commit_sha === "sha1");
    expect(partial).toBeTruthy();
    expect(partial.completed_at).toBeNull();
    expect(client.__tables.engineering_brain_runs.map((r) => r.id)).toContain("run_a");
    expect(client.__tables.engineering_brain_runs.map((r) => r.id)).toContain("run_b");

    // Exact retry: must repair the partial run, not skip it -- and the prune that follows
    // publication keeps the newest 2 COMPLETE runs (repaired run + run_b), deleting only run_a.
    delete client.__failures["engineering_brain_records:insert"];
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords: [] });
    expect(result.skipped).toBe(false);
    expect(result.repaired).toBe(true);
    expect(result.runId).toBe(partial.id);
    expect(result.prunedRunIds).toEqual(["run_a"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual([partial.id, "run_b"].sort());
    const repaired = client.__tables.engineering_brain_runs.find((r) => r.id === partial.id);
    expect(repaired.completed_at).toBeTruthy();
    expect(client.__tables.engineering_brain_records.filter((r) => r.run_id === partial.id)).toHaveLength(3);
    expect(client.__tables.engineering_brain_excluded.filter((r) => r.run_id === partial.id)).toHaveLength(1);
    expect(client.__tables.engineering_brain_records.some((r) => r.run_id === "run_b")).toBe(true);
  });

  it("interrupted bug-fix insert + exact retry repairs the last child table too", async () => {
    const client = fakeSupabaseClient(
      {
        engineering_brain_runs: [
          seedRun("run_a", "2026-01-01T00:00:00.000Z"),
          seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        ],
        engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b")],
      },
      { failures: { "engineering_brain_bug_fixes:insert": "bug insert failed" } },
    );
    const manifest = sampleManifest(2, "2026-01-03T00:00:00.000Z");
    const bugCatalogRecords = [{ sha: "aaa", date: null, subject: "fix: x", pr: null, class: "fix", files: [] }];

    await expect(syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords }))
      .rejects.toThrow(/bug insert failed/);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id)).toContain("run_a");

    delete client.__failures["engineering_brain_bug_fixes:insert"];
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords });
    expect(result.repaired).toBe(true);
    expect(result.prunedRunIds).toEqual(["run_a"]);
    expect(client.__tables.engineering_brain_bug_fixes.filter((r) => r.run_id === result.runId)).toHaveLength(1);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual([result.runId, "run_b"].sort());
  });

  it("repair overwrites stale child content and removes excess rows the manifest does not contain", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        seedRun("run_partial", "2026-01-03T00:00:00.000Z", {
          commit_sha: "sha1", index_content_hash: "hash1", complete: false,
          expected_record_count: 3, expected_excluded_count: 1, expected_bug_fix_count: 5,
        }),
      ],
      engineering_brain_records: [
        seedRecord("run_a"), seedRecord("run_b"),
        { run_id: "run_partial", id: "record_0", source_path: "src/STALE.js" },
        { run_id: "run_partial", id: "record_99", source_path: "src/excess.js" },
      ],
      engineering_brain_bug_fixes: [
        { run_id: "run_partial", id: "bugfix_0", sha: "stale" },
        { run_id: "run_partial", id: "bugfix_7", sha: "excess" },
      ],
    });
    const result = await syncManifestToSupabase({
      supabaseClient: client,
      manifest: sampleManifest(3, "2026-01-03T00:00:00.000Z"),
      bugCatalogRecords: [{ sha: "aaa", date: null, subject: "fix: x", pr: null, class: "fix", files: [] }],
    });
    expect(result.repaired).toBe(true);
    const records = client.__tables.engineering_brain_records.filter((r) => r.run_id === "run_partial");
    expect(records.map((r) => r.id).sort()).toEqual(["record_0", "record_1", "record_2"]);
    expect(records.find((r) => r.id === "record_0").source_path).toBe("src/lib/file0.js");
    expect(client.__tables.engineering_brain_bug_fixes.filter((r) => r.run_id === "run_partial").map((r) => r.id)).toEqual(["bugfix_0"]);
    expect(result.prunedRunIds).toEqual(["run_a"]);
  });

  it("repairs and publishes a legacy unverified run re-synced with its exact manifest", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        seedRun("run_legacy", "2026-01-03T00:00:00.000Z", { legacy: true, commit_sha: "sha1", index_content_hash: "hash1" }),
      ],
      engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b"), seedRecord("run_legacy", 0)],
    });
    const result = await syncManifestToSupabase({
      supabaseClient: client,
      manifest: sampleManifest(3, "2026-01-03T00:00:00.000Z"),
      bugCatalogRecords: [],
    });
    expect(result.repaired).toBe(true);
    expect(result.runId).toBe("run_legacy");
    const legacy = client.__tables.engineering_brain_runs.find((r) => r.id === "run_legacy");
    expect(legacy.completed_at).toBeTruthy();
    expect(legacy.expected_record_count).toBe(3);
    expect(result.prunedRunIds).toEqual(["run_a"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual(["run_b", "run_legacy"]);
  });

  it("fails loudly when publication fails, leaving the run unpublished and older complete runs intact; retry then repairs", async () => {
    const client = fakeSupabaseClient(
      {
        engineering_brain_runs: [
          seedRun("run_a", "2026-01-01T00:00:00.000Z"),
          seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        ],
        engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b")],
      },
      { failures: { "rpc:engineering_brain_publish_and_prune": "connection reset" } },
    );
    const manifest = sampleManifest(2, "2026-01-03T00:00:00.000Z");
    await expect(syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords: [] }))
      .rejects.toThrow(/connection reset/);
    expect(client.__tables.engineering_brain_runs).toHaveLength(3);
    expect(client.__tables.engineering_brain_runs.find((r) => r.commit_sha === "sha1").completed_at).toBeNull();

    delete client.__failures["rpc:engineering_brain_publish_and_prune"];
    const result = await syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords: [] });
    expect(result.repaired).toBe(true);
    expect(result.prunedRunIds).toEqual(["run_a"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual([result.runId, "run_b"].sort());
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

  it("interleaved syncs: an in-progress parent is neither counted nor deleted by the other sync's prune", async () => {
    let releaseFirstPublish;
    let firstPublishReached;
    const firstPublishGate = new Promise((resolve) => { releaseFirstPublish = resolve; });
    const firstPublishSeen = new Promise((resolve) => { firstPublishReached = resolve; });
    let gatedRunId = null;
    const client = fakeSupabaseClient(
      {
        engineering_brain_runs: [
          seedRun("run_a", "2026-01-01T00:00:00.000Z"),
          seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        ],
        engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b")],
      },
      {
        hooks: {
          beforeRpc: async (name, args) => {
            // Hold sync C at the publication gate: its parent + children are written but
            // completed_at is still null while sync D runs to completion.
            if (gatedRunId === null) {
              gatedRunId = args.p_run_id;
              firstPublishReached();
              await firstPublishGate;
            }
          },
        },
      },
    );

    const manifestC = sampleManifest(2, "2026-01-03T00:00:00.000Z", { commit_sha: "shaC", index_content_hash: "hashC" });
    const manifestD = sampleManifest(2, "2026-01-04T00:00:00.000Z", { commit_sha: "shaD", index_content_hash: "hashD" });

    const syncC = syncManifestToSupabase({ supabaseClient: client, manifest: manifestC, bugCatalogRecords: [] });
    await firstPublishSeen;
    const cParent = client.__tables.engineering_brain_runs.find((r) => r.commit_sha === "shaC");
    expect(cParent.completed_at).toBeNull();

    const resultD = await syncManifestToSupabase({ supabaseClient: client, manifest: manifestD, bugCatalogRecords: [] });
    // D published; complete ranking d, b, a (c unpublished, not counted): a pruned,
    // b retained as second complete snapshot, c's parent + children untouched.
    expect(resultD.prunedRunIds).toEqual(["run_a"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort())
      .toEqual([cParent.id, resultD.runId, "run_b"].sort());
    expect(client.__tables.engineering_brain_records.filter((r) => r.run_id === cParent.id)).toHaveLength(2);

    releaseFirstPublish();
    const resultC = await syncC;
    // C publishes; complete ranking d, c, b: b pruned, newest 2 complete retained.
    expect(resultC.prunedRunIds).toEqual(["run_b"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual([cParent.id, resultD.runId].sort());
    expect(client.__tables.engineering_brain_runs.every((r) => r.completed_at)).toBe(true);
  });

  it("concurrent syncs of the exact same manifest converge on one published run", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
      ],
      engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b")],
    });
    const manifest = sampleManifest(3, "2026-01-03T00:00:00.000Z");
    const [first, second] = await Promise.all([
      syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords: [] }),
      syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords: [] }),
    ]);
    expect(first.runId).toBe(second.runId);
    const runsForManifest = client.__tables.engineering_brain_runs.filter((r) => r.commit_sha === "sha1");
    expect(runsForManifest).toHaveLength(1);
    expect(runsForManifest[0].completed_at).toBeTruthy();
    expect(client.__tables.engineering_brain_records.filter((r) => r.run_id === first.runId)).toHaveLength(3);
    expect(client.__tables.engineering_brain_excluded.filter((r) => r.run_id === first.runId)).toHaveLength(1);
    // Newest 2 complete retained: the synced run + run_b.
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual([first.runId, "run_b"].sort());
  });
});

describe("publish fencing (#944 fix-forward)", () => {
  function sampleManifest(recordCount = 3, generatedAt = "2026-01-04T00:00:00.000Z", extra = {}) {
    return {
      commit_sha: "sha1",
      extractor_version: 2,
      schema_version: "1.0",
      index_content_hash: "hash1",
      generated_at: generatedAt,
      counts: { indexed_total: recordCount, excluded_total: 1 },
      records: Array.from({ length: recordCount }, (_, i) => ({
        source_path: `src/lib/file${i}.js`, source_type: "application_source_file", symbol_or_section: null,
        commit_sha: "sha1", content_hash: `h${i}`, authority_level: "current", version: null, details: null,
      })),
      excluded: [{ source_path: "package-lock.json", reason: "lockfile" }],
      ...extra,
    };
  }
  const bug = (sha) => ({ sha, date: "2026-09-26T10:00:00+00:00", subject: `fix: ${sha}`, pr: null, class: "fix", files: ["src/a.js"] });

  it("digest binds bug catalog content, checkout head, and record details -- not just counts", () => {
    const base = {
      commitSha: "sha1", indexContentHash: "hash1", bugCatalogHead: "head1",
      recordRows: [{ id: "record_0", source_path: "a.js", source_type: "t", symbol_or_section: null, commit_sha: "sha1", content_hash: "h", authority_level: "current", version: null, content_tokens: ["x"], details: { b: 1, a: "y" } }],
      excludedRows: [],
      bugRows: [{ id: "bugfix_0", sha: "aaa", date: "2026-09-26T10:00:00+00:00", subject: "fix: x", pr: 1, class: "fix", files: [] }],
    };
    const digest = computeChildContentDigest(base);
    // Equal count, different bug content -> different identity (the silent-rewrite case).
    expect(computeChildContentDigest({ ...base, bugRows: [{ ...base.bugRows[0], subject: "fix: other" }] })).not.toBe(digest);
    // Same rows, catalog mined from a moved checkout -> different identity.
    expect(computeChildContentDigest({ ...base, bugCatalogHead: "head2" })).not.toBe(digest);
    // Record details are bound too.
    expect(computeChildContentDigest({ ...base, recordRows: [{ ...base.recordRows[0], details: { b: 2, a: "y" } }] })).not.toBe(digest);
    // Bug catalog digest likewise binds head.
    expect(computeBugCatalogDigest({ bugRows: base.bugRows, bugCatalogHead: "head1" }))
      .not.toBe(computeBugCatalogDigest({ bugRows: base.bugRows, bugCatalogHead: "head2" }));
    // Postgres jsonb canonical text: keys by (length, bytewise), ", " / ": " spacing.
    expect(pgJsonbText({ bb: 1, a: [true, null, "x"] })).toBe('{"a": [true, null, "x"], "bb": 1}');
  });

  it("#944 interleaving: paused fresh writer (3 bugs) vs adopter with divergent catalog (2 bugs) -- adopter refused, nothing mutated or pruned", async () => {
    let releaseBugInsert;
    let bugInsertReached;
    const gate = new Promise((resolve) => { releaseBugInsert = resolve; });
    const seen = new Promise((resolve) => { bugInsertReached = resolve; });
    let gated = false;
    const client = fakeSupabaseClient(
      {
        engineering_brain_runs: [
          seedRun("run_a", "2026-01-01T00:00:00.000Z"),
          seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        ],
        engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b")],
      },
      {
        hooks: {
          beforeInsert: async (tableName) => {
            // Writer A pauses after its parent + records landed, before its bug insert.
            if (tableName === "engineering_brain_bug_fixes" && !gated) {
              gated = true;
              bugInsertReached();
              await gate;
            }
          },
        },
      },
    );
    const manifest = sampleManifest(2, "2026-01-03T00:00:00.000Z");
    const syncA = syncManifestToSupabase({
      supabaseClient: client, manifest,
      bugCatalogRecords: [bug("a1"), bug("a2"), bug("a3")], bugCatalogHead: "headA",
    });
    await seen;
    const parentA = client.__tables.engineering_brain_runs.find((r) => r.commit_sha === "sha1");
    expect(parentA.completed_at).toBeNull();
    expect(parentA.expected_bug_fix_count).toBe(3);
    expect(parentA.bug_catalog_head).toBe("headA");

    // Writer B: same manifest, catalog from a moved checkout (2 bugs). Pre-fix it adopted
    // A's run, restamped expected=2, published and pruned; A then mutated the published run.
    await expect(syncManifestToSupabase({
      supabaseClient: client, manifest,
      bugCatalogRecords: [bug("a1"), bug("a2")], bugCatalogHead: "headB",
    })).rejects.toThrow(/BRAIN_IDENTITY_MISMATCH/);
    // B wrote/published/pruned nothing: A's claim intact, older complete snapshots intact.
    const afterB = client.__tables.engineering_brain_runs.find((r) => r.id === parentA.id);
    expect(afterB.completed_at).toBeNull();
    expect(afterB.expected_bug_fix_count).toBe(3);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort())
      .toEqual(["run_a", "run_b", parentA.id].sort());
    expect(client.__tables.engineering_brain_bug_fixes).toHaveLength(0);

    releaseBugInsert();
    const resultA = await syncA;
    expect(resultA.runId).toBe(parentA.id);
    expect(resultA.prunedRunIds).toEqual(["run_a"]);
    expect(client.__tables.engineering_brain_bug_fixes.filter((r) => r.run_id === parentA.id)).toHaveLength(3);
    expect(client.__tables.engineering_brain_runs.find((r) => r.id === parentA.id).completed_at).toBeTruthy();
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort()).toEqual(["run_b", parentA.id].sort());
  });

  it("publish then late child mutation: same-identity adopter publishes, paused writer's late writes are fenced, third sync prunes only the oldest valid run", async () => {
    let releaseBugInsert;
    let bugInsertReached;
    const gate = new Promise((resolve) => { releaseBugInsert = resolve; });
    const seen = new Promise((resolve) => { bugInsertReached = resolve; });
    let gated = false;
    const client = fakeSupabaseClient(
      {
        engineering_brain_runs: [
          seedRun("run_a", "2026-01-01T00:00:00.000Z"),
          seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        ],
        engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b")],
      },
      {
        hooks: {
          beforeInsert: async (tableName) => {
            if (tableName === "engineering_brain_bug_fixes" && !gated) {
              gated = true;
              bugInsertReached();
              await gate;
            }
          },
        },
      },
    );
    const manifest = sampleManifest(2, "2026-01-03T00:00:00.000Z");
    const catalog = [bug("a1"), bug("a2")];
    const syncA = syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords: catalog, bugCatalogHead: "headA" });
    await seen;

    // Same manifest + same catalog + same head: adopter repairs and publishes.
    const resultB = await syncManifestToSupabase({ supabaseClient: client, manifest, bugCatalogRecords: catalog, bugCatalogHead: "headA" });
    expect(resultB.repaired).toBe(true);
    expect(resultB.prunedRunIds).toEqual(["run_a"]);
    const publishedBugs = client.__tables.engineering_brain_bug_fixes
      .filter((r) => r.run_id === resultB.runId).map((r) => ({ ...r }));
    expect(publishedBugs).toHaveLength(2);

    // A resumes: its late bug insert hits the fence; A reports the concurrent publish
    // instead of mutating the published snapshot or failing the sync.
    releaseBugInsert();
    const resultA = await syncA;
    expect(resultA.skipped).toBe(true);
    expect(resultA.runId).toBe(resultB.runId);
    expect(client.__tables.engineering_brain_bug_fixes.filter((r) => r.run_id === resultB.runId)).toEqual(publishedBugs);

    // Direct late mutations of the published run are refused at the boundary.
    const lateInsert = await client.from("engineering_brain_bug_fixes")
      .insert([{ run_id: resultB.runId, id: "bugfix_9", sha: "late", date: null, subject: "fix: late", pr: null, class: "fix", files: [] }]);
    expect(lateInsert.error.message).toMatch(/BRAIN_PUBLISHED_IMMUTABLE/);
    const lateUpsert = await client.from("engineering_brain_bug_fixes")
      .upsert([{ run_id: resultB.runId, id: "bugfix_0", sha: "rewritten", date: null, subject: "fix: rewritten", pr: null, class: "fix", files: [] }], { onConflict: "run_id,id" });
    expect(lateUpsert.error.message).toMatch(/BRAIN_PUBLISHED_IMMUTABLE/);
    expect(client.__tables.engineering_brain_bug_fixes.filter((r) => r.run_id === resultB.runId)).toEqual(publishedBugs);

    // Third, distinct sync publishes and prunes: valid recovery snapshots retained
    // (newest 2 complete = third run + the fenced published run; run_b pruned).
    const resultC = await syncManifestToSupabase({
      supabaseClient: client,
      manifest: sampleManifest(2, "2026-01-04T00:00:00.000Z", { commit_sha: "shaC", index_content_hash: "hashC" }),
      bugCatalogRecords: catalog, bugCatalogHead: "headA",
    });
    expect(resultC.prunedRunIds).toEqual(["run_b"]);
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort())
      .toEqual([resultB.runId, resultC.runId].sort());
    expect(client.__tables.engineering_brain_bug_fixes.filter((r) => r.run_id === resultB.runId)).toEqual(publishedBugs);
  });

  it("negative control: equal-count divergent content cannot adopt a claimed run", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
      ],
      engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b")],
    });
    const manifest = sampleManifest(2, "2026-01-03T00:00:00.000Z");
    // First attempt fails at publish, leaving a claimed unpublished run.
    client.__failures["rpc:engineering_brain_publish_and_prune"] = "connection reset";
    await expect(syncManifestToSupabase({
      supabaseClient: client, manifest, bugCatalogRecords: [bug("a1"), bug("a2")], bugCatalogHead: "headA",
    })).rejects.toThrow(/connection reset/);
    delete client.__failures["rpc:engineering_brain_publish_and_prune"];
    // Same bug count, different bug content, same head: still a different identity.
    await expect(syncManifestToSupabase({
      supabaseClient: client, manifest, bugCatalogRecords: [bug("a1"), bug("zz")], bugCatalogHead: "headA",
    })).rejects.toThrow(/BRAIN_IDENTITY_MISMATCH/);
    expect(client.__tables.engineering_brain_runs).toHaveLength(3);
    // Exact retry with the claimed identity repairs and publishes.
    const result = await syncManifestToSupabase({
      supabaseClient: client, manifest, bugCatalogRecords: [bug("a1"), bug("a2")], bugCatalogHead: "headA",
    });
    expect(result.repaired).toBe(true);
    expect(result.prunedRunIds).toEqual(["run_a"]);
  });

  it("negative control: divergent writer cannot skip-prune on behalf of a published run", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        seedRun("run_c", "2026-01-03T00:00:00.000Z"),
      ],
      engineering_brain_records: [seedRecord("run_a"), seedRecord("run_b"), seedRecord("run_c")],
    });
    const manifest = sampleManifest(2, "2026-01-04T00:00:00.000Z");
    const published = await syncManifestToSupabase({
      supabaseClient: client, manifest, bugCatalogRecords: [bug("a1")], bugCatalogHead: "headA",
    });
    expect(published.prunedRunIds).toEqual(["run_a", "run_b"]);
    await expect(syncManifestToSupabase({
      supabaseClient: client, manifest, bugCatalogRecords: [bug("a1"), bug("a2")], bugCatalogHead: "headB",
    })).rejects.toThrow(/BRAIN_IDENTITY_MISMATCH/);
    // Nothing pruned or mutated by the divergent writer.
    expect(client.__tables.engineering_brain_runs.map((r) => r.id).sort())
      .toEqual(["run_c", published.runId].sort());
    expect(client.__tables.engineering_brain_bug_fixes.filter((r) => r.run_id === published.runId)).toHaveLength(1);
  });

  it("negative control: publish refuses same-count altered content (digest mismatch) and deletes nothing", async () => {
    const manifest = sampleManifest(2, "2026-01-03T00:00:00.000Z");
    const recordRows = manifest.records.map((record, i) => ({
      run_id: "run_partial", id: `record_${i}`, source_path: record.source_path, source_type: record.source_type,
      symbol_or_section: null, commit_sha: "sha1", content_hash: record.content_hash,
      content_tokens: null, authority_level: "current", version: null, details: null,
    }));
    const excludedRows = [{ run_id: "run_partial", id: "excluded_0", source_path: "package-lock.json", reason: "lockfile" }];
    const digest = computeChildContentDigest({
      commitSha: "sha1", indexContentHash: "hash1", bugCatalogHead: "headA",
      recordRows, excludedRows, bugRows: [],
    });
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_a", "2026-01-01T00:00:00.000Z"),
        seedRun("run_b", "2026-01-02T00:00:00.000Z"),
        seedRun("run_partial", "2026-01-03T00:00:00.000Z", {
          commit_sha: "sha1", index_content_hash: "hash1", complete: false,
          expected_record_count: 2, expected_excluded_count: 1, expected_bug_fix_count: 0,
          child_content_digest: digest, bug_catalog_head: "headA",
        }),
      ],
      engineering_brain_records: [
        seedRecord("run_a"), seedRecord("run_b"),
        // Same count, silently altered content.
        { ...recordRows[0], source_path: "src/TAMPERED.js" }, recordRows[1],
      ],
      engineering_brain_excluded: excludedRows,
    });
    await expect(publishAndPruneBrainRun(client, { runId: "run_partial" }))
      .rejects.toThrow(/BRAIN_CONTENT_DIGEST_MISMATCH/);
    expect(client.__tables.engineering_brain_runs).toHaveLength(3);
    expect(client.__tables.engineering_brain_runs.find((r) => r.id === "run_partial").completed_at).toBeNull();
  });

  it("negative control: an invalid complete marker blocks the prune instead of displacing a good snapshot", async () => {
    const client = fakeSupabaseClient({
      engineering_brain_runs: [
        seedRun("run_good_old", "2026-01-01T00:00:00.000Z"),
        seedRun("run_good_new", "2026-01-02T00:00:00.000Z"),
        // Marked complete but its children do not match its expected counts (the
        // pre-fencing mutation residue): it must not count toward keep or cause a prune.
        seedRun("run_invalid", "2026-01-03T00:00:00.000Z", { expected_record_count: 5 }),
      ],
      engineering_brain_records: [seedRecord("run_good_old"), seedRecord("run_good_new"), seedRecord("run_invalid")],
    });
    await expect(syncManifestToSupabase({
      supabaseClient: client,
      manifest: sampleManifest(2, "2026-01-04T00:00:00.000Z", { commit_sha: "shaD", index_content_hash: "hashD" }),
      bugCatalogRecords: [], bugCatalogHead: "headA",
    })).rejects.toThrow(/BRAIN_COMPLETE_RUN_INVALID/);
    // Both good snapshots retained; nothing deleted.
    expect(client.__tables.engineering_brain_runs.map((r) => r.id)).toContain("run_good_old");
    expect(client.__tables.engineering_brain_runs.map((r) => r.id)).toContain("run_good_new");
    expect(client.__tables.engineering_brain_records.some((r) => r.run_id === "run_good_old")).toBe(true);
  });
});
