import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

import { computeChildContentDigest } from "../../../../scripts/engineering-brain/persistence/syncManifestToSupabase.mjs";

// #944 fix-forward: publish fencing. Unlike the #927 migration test (text-matching),
// this executes the real migration chain in PGlite: base persistence + bug fixes +
// content tokens + run completion (20261228150000, already applied in production) +
// publish fencing (20261228220000, file-only). The genuine two-session interleavings
// (share-lock vs FOR UPDATE) need a real multi-connection Postgres and are proven
// separately against scratch PG16; here the single-session contract is pinned:
// identity binding, digest parity JS<->SQL, published immutability, RPC-only
// completion/prune cascade, and invalid-complete prune refusal.

const MIGRATIONS = [
  "20260830000000_create_engineering_brain_persistence.sql",
  "20260929000000_engineering_brain_bug_fixes.sql",
  "20260929190000_engineering_brain_content_tokens.sql",
  "20261228150000_engineering_brain_run_completion.sql",
  "20261228220000_engineering_brain_publish_fencing.sql",
];

const sql210000 = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261228220000_engineering_brain_publish_fencing.sql"),
  "utf8",
).toLowerCase();

let db;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
  `);
  for (const file of MIGRATIONS) {
    await db.exec(readFileSync(resolve(process.cwd(), "supabase/migrations", file), "utf8"));
  }
}, 60000);

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await db.exec("truncate engineering_brain_runs cascade");
});

function sampleChildren(runId) {
  return {
    recordRows: [
      {
        run_id: runId, id: "record_0", source_path: "src/üñïcode.js", source_type: "application_source_file",
        symbol_or_section: null, commit_sha: "sha1", content_hash: "h0", authority_level: "current",
        version: null, content_tokens: ["mortgage", "home"], details: { families: ["a", "b"], score: 1.5, nested: { z: 1, aa: true } },
      },
      {
        run_id: runId, id: "record_1", source_path: "docs/x.md", source_type: "canonical_document_file",
        symbol_or_section: "Section \"quoted\"", commit_sha: "sha1", content_hash: "h1", authority_level: "current",
        version: "2", content_tokens: null, details: null,
      },
    ],
    excludedRows: [{ run_id: runId, id: "excluded_0", source_path: "package-lock.json", reason: "lockfile" }],
    bugRows: [
      { run_id: runId, id: "bugfix_0", sha: "aaa", date: "2026-09-26T10:00:00+00:00", subject: "fix: ledger | pipe", pr: 448, class: "fix", files: ["src/a.js", "src/b.js"] },
      { run_id: runId, id: "bugfix_1", sha: "bbb", date: null, subject: "Revert \"feat: x\"", pr: null, class: "revert", files: [] },
    ],
  };
}

async function insertRun(runId, { generatedAt = "2026-01-03T00:00:00Z", commitSha = `sha-${runId}`, hash = `hash-${runId}`, head = "headA", children = null, digestOverride = null, expectedOverride = null } = {}) {
  const kids = children ?? sampleChildren(runId);
  const digest = digestOverride ?? computeChildContentDigest({
    commitSha, indexContentHash: hash, bugCatalogHead: head,
    recordRows: kids.recordRows, excludedRows: kids.excludedRows, bugRows: kids.bugRows,
  });
  const expected = expectedOverride ?? {
    records: kids.recordRows.length, excluded: kids.excludedRows.length, bugs: kids.bugRows.length,
  };
  await db.query(
    `insert into engineering_brain_runs
       (id, commit_sha, extractor_version, schema_version, index_content_hash, generated_at, counts,
        expected_record_count, expected_excluded_count, expected_bug_fix_count,
        child_content_digest, bug_catalog_digest, bug_catalog_head)
     values ($1,$2,2,'1.0',$3,$4,'{}'::jsonb,$5,$6,$7,$8,$9,$10)`,
    [runId, commitSha, hash, generatedAt, expected.records, expected.excluded, expected.bugs,
      digest, "b".repeat(32), head],
  );
  for (const row of kids.recordRows) {
    await db.query(
      `insert into engineering_brain_records
         (run_id,id,source_path,source_type,symbol_or_section,commit_sha,content_hash,authority_level,version,details,content_tokens)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb)`,
      [row.run_id, row.id, row.source_path, row.source_type, row.symbol_or_section, row.commit_sha,
        row.content_hash, row.authority_level, row.version,
        row.details === null ? null : JSON.stringify(row.details),
        row.content_tokens === null ? null : JSON.stringify(row.content_tokens)],
    );
  }
  for (const row of kids.excludedRows) {
    await db.query("insert into engineering_brain_excluded (run_id,id,source_path,reason) values ($1,$2,$3,$4)",
      [row.run_id, row.id, row.source_path, row.reason]);
  }
  for (const row of kids.bugRows) {
    await db.query(
      "insert into engineering_brain_bug_fixes (run_id,id,sha,date,subject,pr,class,files) values ($1,$2,$3,$4,$5,$6,$7,$8)",
      [row.run_id, row.id, row.sha, row.date, row.subject, row.pr, row.class, row.files],
    );
  }
  return { digest, kids };
}

async function publish(runId, keep = 2) {
  const { rows } = await db.query(
    "select public.engineering_brain_publish_and_prune($1,$2) as result", [runId, keep],
  );
  return rows[0].result;
}

describe("publish fencing migration 20261228220000 (executed)", () => {
  it("SQL digest recomputation matches the JS canonical digest exactly", async () => {
    const { digest } = await insertRun("run_1");
    const { rows } = await db.query(
      "select public.engineering_brain_child_content_digest('run_1') as digest",
    );
    expect(rows[0].digest).toBe(digest);
  }, 30000);

  it("publishes, then refuses every late child mutation and identity change", async () => {
    await insertRun("run_1");
    const result = await publish("run_1");
    expect(result.pruned_run_ids).toEqual([]);

    await expect(db.query(
      "insert into engineering_brain_bug_fixes (run_id,id,sha,subject,class) values ('run_1','bugfix_9','late','fix: late','fix')",
    )).rejects.toThrow(/BRAIN_PUBLISHED_IMMUTABLE/);
    await expect(db.query(
      "update engineering_brain_records set source_path='src/TAMPERED.js' where run_id='run_1' and id='record_0'",
    )).rejects.toThrow(/BRAIN_PUBLISHED_IMMUTABLE/);
    await expect(db.query(
      "delete from engineering_brain_records where run_id='run_1' and id='record_0'",
    )).rejects.toThrow(/BRAIN_PUBLISHED_IMMUTABLE/);
    await expect(db.query(
      "update engineering_brain_runs set expected_bug_fix_count=99 where id='run_1'",
    )).rejects.toThrow(/BRAIN_PUBLISHED_IMMUTABLE/);
    await expect(db.query(
      `update engineering_brain_runs set child_content_digest='${"c".repeat(32)}' where id='run_1'`,
    )).rejects.toThrow(/BRAIN_PUBLISHED_IMMUTABLE/);
    // Manual delete of a published run outside the RPC prune is refused too.
    await expect(db.query("delete from engineering_brain_runs where id='run_1'"))
      .rejects.toThrow(/BRAIN_PUBLISHED_IMMUTABLE/);

    const { rows } = await db.query(
      "select (select count(*)::int from engineering_brain_records where run_id='run_1') as records, (select count(*)::int from engineering_brain_bug_fixes where run_id='run_1') as bugs",
    );
    expect(rows[0]).toEqual({ records: 2, bugs: 2 });
  }, 30000);

  it("refuses direct completion stamping, insert-already-complete, and identity rebinding", async () => {
    await insertRun("run_1");
    await expect(db.query("update engineering_brain_runs set completed_at=now() where id='run_1'"))
      .rejects.toThrow(/BRAIN_PUBLISH_VIA_RPC_ONLY/);
    await expect(db.query(
      `insert into engineering_brain_runs (id,commit_sha,extractor_version,schema_version,index_content_hash,generated_at,counts,completed_at)
       values ('run_x','shax',2,'1.0','hashx',now(),'{}'::jsonb,now())`,
    )).rejects.toThrow(/BRAIN_PUBLISH_VIA_RPC_ONLY/);
    await expect(db.query(
      `update engineering_brain_runs set child_content_digest='${"d".repeat(32)}' where id='run_1'`,
    )).rejects.toThrow(/BRAIN_IDENTITY_MISMATCH/);
    await expect(db.query(
      "update engineering_brain_runs set bug_catalog_head='headB' where id='run_1'",
    )).rejects.toThrow(/BRAIN_IDENTITY_MISMATCH/);
  }, 30000);

  it("negative control: same-count altered content refuses publication (digest mismatch)", async () => {
    const kids = sampleChildren("run_1");
    const digest = computeChildContentDigest({
      commitSha: "sha-run_1", indexContentHash: "hash-run_1", bugCatalogHead: "headA",
      recordRows: kids.recordRows, excludedRows: kids.excludedRows, bugRows: kids.bugRows,
    });
    kids.recordRows[0] = { ...kids.recordRows[0], source_path: "src/TAMPERED.js" };
    await insertRun("run_1", { children: kids, digestOverride: digest });
    await expect(publish("run_1")).rejects.toThrow(/BRAIN_CONTENT_DIGEST_MISMATCH/);
    const { rows } = await db.query("select completed_at from engineering_brain_runs where id='run_1'");
    expect(rows[0].completed_at).toBeNull();
  }, 30000);

  it("negative control: new publication without identity is refused", async () => {
    await db.query(
      `insert into engineering_brain_runs (id,commit_sha,extractor_version,schema_version,index_content_hash,generated_at,counts,expected_record_count,expected_excluded_count,expected_bug_fix_count)
       values ('run_legacy','sha-legacy',2,'1.0','hash-legacy','2026-01-03T00:00:00Z','{}'::jsonb,0,0,0)`,
    );
    await expect(publish("run_legacy")).rejects.toThrow(/BRAIN_IDENTITY_MISSING/);
  }, 30000);

  it("prune cascade deletes published children only via the RPC; invalid complete marker blocks prune", async () => {
    await insertRun("run_old", { generatedAt: "2026-01-01T00:00:00Z" });
    await publish("run_old");
    await insertRun("run_mid", { generatedAt: "2026-01-02T00:00:00Z" });
    await publish("run_mid");
    await insertRun("run_new", { generatedAt: "2026-01-03T00:00:00Z" });
    const result = await publish("run_new");
    expect(result.pruned_run_ids).toEqual(["run_old"]);
    const { rows } = await db.query("select id from engineering_brain_runs order by id");
    expect(rows.map((r) => r.id)).toEqual(["run_mid", "run_new"]);
    const { rows: orphanRows } = await db.query(
      "select count(*)::int as n from engineering_brain_records where run_id='run_old'",
    );
    expect(orphanRows[0].n).toBe(0);

    // Corrupt a complete marker the pre-fencing way is now impossible via child
    // writes; simulate residue by claiming a run complete through the RPC with
    // counts that later... instead directly verify the RPC re-verification path:
    // a complete run whose expected counts were stamped wrong pre-publish cannot
    // exist via the RPC, so insert residue with the publish flag set manually.
    await db.exec("select set_config('forge.brain_publish','1',false)");
    await insertRun("run_invalid", {
      generatedAt: "2026-01-04T00:00:00Z",
      expectedOverride: { records: 99, excluded: 1, bugs: 2 },
    });
    await db.query("update engineering_brain_runs set completed_at=now() where id='run_invalid'");
    await db.exec("select set_config('forge.brain_publish','',false)");

    await insertRun("run_third", { generatedAt: "2026-01-05T00:00:00Z" });
    await expect(publish("run_third")).rejects.toThrow(/BRAIN_COMPLETE_RUN_INVALID/);
    const { rows: after } = await db.query("select id from engineering_brain_runs order by id");
    expect(after.map((r) => r.id)).toContain("run_mid");
    expect(after.map((r) => r.id)).toContain("run_new");
  }, 30000);

  it("keeps RPC execute service_role only", async () => {
    await insertRun("run_1");
    await db.exec("set role anon");
    await expect(publish("run_1")).rejects.toThrow(/permission denied/);
    await db.exec("reset role");
    await db.exec("set role authenticated");
    await expect(publish("run_1")).rejects.toThrow(/permission denied/);
    await db.exec("reset role");
    await db.exec("set role service_role");
    const result = await publish("run_1");
    expect(result.run_id).toBe("run_1");
    await db.exec("reset role");
  }, 30000);

  it("migration is file-only, builds on 20261228150000, and does not undo it", () => {
    expect(sql210000).toContain("file only");
    expect(sql210000).toContain("20261228150000 is already applied and is not undone");
    expect(sql210000).not.toContain("drop column");
    expect(sql210000).not.toContain("drop function public.engineering_brain_publish_and_prune");
    expect(sql210000).toContain("brain_published_immutable");
    expect(sql210000).toContain("brain_identity_mismatch");
    expect(sql210000).toContain("brain_content_digest_mismatch");
    expect(sql210000).toContain("brain_complete_run_invalid");
    expect(sql210000).toContain("for share");
    expect(sql210000).toContain("forge.brain_prune");
  });
});
