import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261228150000_engineering_brain_run_completion.sql"),
  "utf8",
).toLowerCase();

describe("Engineering Brain run completion migration (#927 fix-forward)", () => {
  it("adds the durable completion marker and expected child counts to the parent run", () => {
    expect(sql).toContain("add column if not exists completed_at timestamptz");
    expect(sql).toContain("add column if not exists expected_record_count integer");
    expect(sql).toContain("add column if not exists expected_excluded_count integer");
    expect(sql).toContain("add column if not exists expected_bug_fix_count integer");
  });

  it("refuses a completion marker without the full expected-count triple, and negative counts", () => {
    expect(sql).toContain("engineering_brain_runs_completion_requires_expected_counts");
    expect(sql).toContain("engineering_brain_runs_expected_counts_nonnegative");
  });

  it("does not backfill completion for legacy runs whose bug-fix completeness is unverifiable", () => {
    expect(sql).not.toContain("set completed_at = created_at");
    expect(sql).not.toMatch(/update engineering_brain_runs\s+set completed_at = coalesce\(completed_at, created_at\)/);
  });

  it("publishes and prunes in one serialized transaction", () => {
    expect(sql).toContain("create or replace function public.engineering_brain_publish_and_prune(");
    expect(sql).toContain("security definer");
    expect(sql).toContain("set search_path = public");
    expect(sql).toContain("pg_advisory_xact_lock(hashtext('engineering_brain_publish_and_prune'))");
    expect(sql).toContain("for update");
  });

  it("refuses keep_count below 2 in SQL", () => {
    expect(sql).toContain("p_keep_count < 2");
    expect(sql).toContain("brain_invalid_keep_count");
  });

  it("verifies actual child counts against expected counts before stamping completed_at", () => {
    expect(sql).toContain("brain_expected_counts_missing");
    expect(sql).toContain("brain_incomplete_run");
    const verifyIdx = sql.indexOf("brain_incomplete_run");
    const stampIdx = sql.indexOf("set completed_at = coalesce(completed_at, now())");
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(stampIdx).toBeGreaterThan(verifyIdx);
    for (const table of ["engineering_brain_records", "engineering_brain_excluded", "engineering_brain_bug_fixes"]) {
      expect(sql).toContain(`from ${table} where run_id = p_run_id`);
    }
  });

  it("ranks and deletes only complete runs, protecting the just-published run", () => {
    expect(sql).toContain("where completed_at is not null");
    expect(sql).toContain("complete_rank > p_keep_count");
    expect(sql).toContain("and id <> p_run_id");
    // The delete set is drawn from the ranked complete runs, never from all runs.
    expect(sql).toContain("delete from engineering_brain_runs\n        where id in (select id from doomed)");
    expect(sql).not.toContain("delete from engineering_brain_records");
    expect(sql).not.toContain("delete from engineering_brain_excluded");
    expect(sql).not.toContain("delete from engineering_brain_bug_fixes");
  });

  it("is service_role only: no public, anon, or authenticated execute", () => {
    expect(sql).toContain("revoke all on function public.engineering_brain_publish_and_prune(text, integer) from public");
    expect(sql).toContain("revoke all on function public.engineering_brain_publish_and_prune(text, integer) from anon");
    expect(sql).toContain("revoke all on function public.engineering_brain_publish_and_prune(text, integer) from authenticated");
    expect(sql).toContain("grant execute on function public.engineering_brain_publish_and_prune(text, integer) to service_role");
  });

  it("touches no tenant, ledger, or other application table", () => {
    expect(sql).not.toContain("tenant");
    expect(sql).not.toContain("ledger");
    expect(sql).not.toContain("drop table");
  });
});
