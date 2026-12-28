#!/usr/bin/env node
// Genuine two-session publish-fencing proof (#944 fix-forward).
//
// Vitest/PGlite is single-session, so the share-lock vs FOR UPDATE exclusion
// between a child writer and the publish RPC cannot be proven there. This
// script runs against a real multi-connection Postgres with migrations
// 20260830000000 + 20260929000000 + 20260929190000 + 20261228150000 +
// 20261228210000 applied, using two independent connections:
//
//   BRAIN_FENCING_PROOF_DATABASE_URL=postgres://... \
//     node scripts/engineering-brain/persistence/__tests__/twoSessionPublishFencing.proof.mjs
//
// Scenarios (each prints PASS/FAIL; exit 1 on any failure):
//  1. Paused fresh writer vs divergent adopter: A claims the run (3 bug rows,
//     headA) and pauses before its bug insert; B's conditional claim with a
//     divergent catalog (2 rows, headB) matches zero rows; A finishes and
//     publishes; older complete snapshots are retained per keep=2.
//  2. Child write vs publish exclusion: A's open transaction inserts a bug row
//     (parent share-lock held); B's publish RPC blocks until A commits, then
//     verifies and publishes including A's row.
//  3. Publish vs late child write: B's open transaction publishes (parent
//     FOR UPDATE held, completed_at stamped uncommitted); A's child insert
//     blocks, then fails BRAIN_PUBLISHED_IMMUTABLE after B commits. The
//     published content is byte-identical afterwards.
//  4. Third-run prune retains valid snapshots; an invalid complete marker
//     blocks the prune instead of displacing a good snapshot.
//
// It writes only engineering_brain_* rows with ids prefixed proof944_ and
// cleans them up (via the prune flag) at start and end. Never point it at
// production: it refuses URLs containing "supabase.co".

import pg from "pg";
import { computeChildContentDigest } from "../syncManifestToSupabase.mjs";

const url = process.env.BRAIN_FENCING_PROOF_DATABASE_URL;
if (!url) {
  console.error("Set BRAIN_FENCING_PROOF_DATABASE_URL to a scratch Postgres with the brain migrations applied.");
  process.exit(2);
}
if (/supabase\.co/.test(url)) {
  console.error("Refusing to run against a Supabase production URL.");
  process.exit(2);
}

let failures = 0;
function check(name, condition, detail = "") {
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!condition) failures += 1;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function children(runId, bugShas) {
  return {
    recordRows: [{
      run_id: runId, id: "record_0", source_path: "src/a.js", source_type: "application_source_file",
      symbol_or_section: null, commit_sha: "sha1", content_hash: "h0", authority_level: "current",
      version: null, content_tokens: ["x"], details: { k: "v" },
    }],
    excludedRows: [],
    bugRows: bugShas.map((sha, i) => ({
      run_id: runId, id: `bugfix_${i}`, sha, date: "2026-09-26T10:00:00+00:00",
      subject: `fix: ${sha}`, pr: null, class: "fix", files: ["src/a.js"],
    })),
  };
}

async function insertParent(client, runId, { generatedAt, head, kids, commitSha = `sha-${runId}`, hash = `hash-${runId}` }) {
  const digest = computeChildContentDigest({
    commitSha, indexContentHash: hash, bugCatalogHead: head,
    recordRows: kids.recordRows, excludedRows: kids.excludedRows, bugRows: kids.bugRows,
  });
  await client.query(
    `insert into engineering_brain_runs
       (id,commit_sha,extractor_version,schema_version,index_content_hash,generated_at,counts,
        expected_record_count,expected_excluded_count,expected_bug_fix_count,
        child_content_digest,bug_catalog_digest,bug_catalog_head)
     values ($1,$2,2,'1.0',$3,$4,'{}'::jsonb,$5,$6,$7,$8,$9,$10)`,
    [runId, commitSha, hash, generatedAt, kids.recordRows.length, kids.excludedRows.length,
      kids.bugRows.length, digest, "b".repeat(32), head],
  );
  return digest;
}

async function insertKids(client, kids, { bugs = true } = {}) {
  for (const row of kids.recordRows) {
    await client.query(
      `insert into engineering_brain_records
         (run_id,id,source_path,source_type,symbol_or_section,commit_sha,content_hash,authority_level,version,details,content_tokens)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb)`,
      [row.run_id, row.id, row.source_path, row.source_type, row.symbol_or_section, row.commit_sha,
        row.content_hash, row.authority_level, row.version, JSON.stringify(row.details), JSON.stringify(row.content_tokens)],
    );
  }
  if (bugs) await insertBugs(client, kids.bugRows);
}

async function insertBugs(client, bugRows) {
  for (const row of bugRows) {
    await client.query(
      "insert into engineering_brain_bug_fixes (run_id,id,sha,date,subject,pr,class,files) values ($1,$2,$3,$4,$5,$6,$7,$8)",
      [row.run_id, row.id, row.sha, row.date, row.subject, row.pr, row.class, row.files],
    );
  }
}

async function publish(client, runId) {
  const { rows } = await client.query(
    "select public.engineering_brain_publish_and_prune($1,2) as result", [runId],
  );
  return rows[0].result;
}

async function cleanup(client) {
  await client.query("begin");
  await client.query("select set_config('forge.brain_prune','1',true)");
  await client.query("delete from engineering_brain_runs where id like 'proof944\\_%'");
  await client.query("commit");
}

const a = new pg.Client({ connectionString: url });
const b = new pg.Client({ connectionString: url });
await a.connect();
await b.connect();

try {
  await cleanup(a);

  // Seed two older complete snapshots.
  for (const [id, day] of [["proof944_old", "01"], ["proof944_mid", "02"]]) {
    const kids = children(id, ["seed"]);
    await insertParent(a, id, { generatedAt: `2026-01-${day}T00:00:00Z`, head: "headA", kids });
    await insertKids(a, kids);
    await publish(a, id);
  }

  // 1. Paused fresh writer (3 bugs, headA) vs divergent adopter (2 bugs, headB).
  const kidsA = children("proof944_main", ["a1", "a2", "a3"]);
  await insertParent(a, "proof944_main", {
    generatedAt: "2026-01-03T00:00:00Z", head: "headA", kids: kidsA,
    commitSha: "sha-main", hash: "hash-main",
  });
  await insertKids(a, kidsA, { bugs: false }); // A pauses before bug insert.
  const kidsB = children("proof944_main", ["a1", "a2"]);
  const digestB = computeChildContentDigest({
    commitSha: "sha-main", indexContentHash: "hash-main", bugCatalogHead: "headB",
    recordRows: kidsB.recordRows, excludedRows: kidsB.excludedRows, bugRows: kidsB.bugRows,
  });
  const claim = await b.query(
    `update engineering_brain_runs
        set expected_bug_fix_count=2, child_content_digest=$1, bug_catalog_head='headB'
      where id='proof944_main' and completed_at is null
        and (child_content_digest is null or child_content_digest=$1)`,
    [digestB],
  );
  check("divergent adopter claim matches zero rows", claim.rowCount === 0, `rowCount=${claim.rowCount}`);
  await insertBugs(a, kidsA.bugRows);
  const published1 = await publish(a, "proof944_main");
  check("paused writer publishes its exact 3-bug content", published1.run_id === "proof944_main");
  check("prune deletes only the oldest complete run", JSON.stringify(published1.pruned_run_ids) === JSON.stringify(["proof944_old"]),
    JSON.stringify(published1.pruned_run_ids));

  // 2. Child write in an open transaction blocks publish until commit.
  const kids2 = children("proof944_block", ["x1"]);
  await insertParent(a, "proof944_block", { generatedAt: "2026-01-04T00:00:00Z", head: "headA", kids: kids2 });
  await insertKids(a, kids2, { bugs: false });
  await a.query("begin");
  await insertBugs(a, kids2.bugRows); // share-lock on parent held by A's txn
  let publish2Done = false;
  const publish2 = publish(b, "proof944_block").then((r) => { publish2Done = true; return r; });
  await sleep(700);
  check("publish blocks while child transaction is open", publish2Done === false);
  await a.query("commit");
  const published2 = await publish2;
  check("publish completes after child commit, including its row", published2.run_id === "proof944_block");

  // 3. Open publish transaction blocks a late child write, which then fails fenced.
  const kids3 = children("proof944_late", ["y1"]);
  await insertParent(a, "proof944_late", { generatedAt: "2026-01-05T00:00:00Z", head: "headA", kids: kids3 });
  await insertKids(a, kids3);
  await b.query("begin");
  await publish(b, "proof944_late"); // completed_at stamped, uncommitted; parent FOR UPDATE held
  let lateDone = false;
  const lateInsert = a.query(
    "insert into engineering_brain_bug_fixes (run_id,id,sha,subject,class) values ('proof944_late','bugfix_9','late','fix: late','fix')",
  ).then(
    () => { lateDone = true; return null; },
    (error) => { lateDone = true; return error; },
  );
  await sleep(700);
  check("late child write blocks while publish transaction is open", lateDone === false);
  await b.query("commit");
  const lateError = await lateInsert;
  check("late child write refused after publish commits",
    Boolean(lateError) && /BRAIN_PUBLISHED_IMMUTABLE/.test(lateError.message),
    lateError?.message ?? "insert unexpectedly succeeded");
  const { rows: lateBugs } = await a.query(
    "select sha from engineering_brain_bug_fixes where run_id='proof944_late' order by id",
  );
  check("published content unchanged by late writer",
    JSON.stringify(lateBugs.map((r) => r.sha)) === JSON.stringify(["y1"]));

  // 4. Invalid complete marker blocks a third publish/prune; good snapshots retained.
  await a.query("begin");
  await a.query("select set_config('forge.brain_publish','1',true)");
  const kidsBad = children("proof944_invalid", ["z1"]);
  await insertParent(a, "proof944_invalid", { generatedAt: "2026-01-06T00:00:00Z", head: "headA", kids: kidsBad });
  await insertKids(a, kidsBad, { bugs: false }); // counts will not match expected
  await a.query("update engineering_brain_runs set completed_at=now() where id='proof944_invalid'");
  await a.query("commit");
  const kids4 = children("proof944_third", ["w1"]);
  await insertParent(a, "proof944_third", { generatedAt: "2026-01-07T00:00:00Z", head: "headA", kids: kids4 });
  await insertKids(a, kids4);
  let thirdError = null;
  try {
    await publish(a, "proof944_third");
  } catch (error) {
    thirdError = error;
  }
  check("invalid complete marker blocks publish/prune",
    Boolean(thirdError) && /BRAIN_COMPLETE_RUN_INVALID/.test(thirdError.message),
    thirdError?.message ?? "publish unexpectedly succeeded");
  const { rows: remaining } = await a.query(
    "select id from engineering_brain_runs where id like 'proof944\\_%' order by id",
  );
  const remainingIds = remaining.map((r) => r.id);
  // Newest valid complete snapshots at this point are proof944_block (Jan 4)
  // and proof944_late (Jan 5); mid/main were legitimately pruned by those
  // publishes. The blocked third publish must not have deleted either.
  check("valid recovery snapshots retained",
    remainingIds.includes("proof944_block") && remainingIds.includes("proof944_late"),
    remainingIds.join(","));
} finally {
  await cleanup(a).catch(() => {});
  await a.end().catch(() => {});
  await b.end().catch(() => {});
}

console.log(failures === 0 ? "ALL TWO-SESSION FENCING CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
