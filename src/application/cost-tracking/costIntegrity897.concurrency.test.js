// FORGE Cost Tracking #897 fix-forward -- two-session cycle race proof
// against a real PostgreSQL server (PGlite is single-session and cannot
// interleave transactions). Spawns a throwaway cluster in a temp dir and
// runs the exact verdict scenario in two databases:
//   - NEGATIVE CONTROL (pre-fix migrations only): session 1 sets
//     A.parent = B, session 2 sets B.parent = A, both see the other as a
//     root, both commit, and the tree contains a cycle. This proves the
//     harness reproduces the bug the fix must close.
//   - FIXED (plus 20261228140000): session 2 blocks on the per-owner
//     advisory lock while session 1 is uncommitted, then is refused with
//     23514 once session 1 commits; the final tree is acyclic. A
//     reparent under a different owner is not blocked meanwhile
//     (serialization is per owner, not global).
// Skips only when no PostgreSQL server binaries are available on the
// machine running the suite (initdb/pg_ctl); on the FORGE VM they are
// present and the test executes.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";

function findPgBin() {
  const candidates = [];
  if (process.env.PG_BIN) candidates.push(process.env.PG_BIN);
  const which = spawnSync("which", ["initdb"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) {
    candidates.push(dirname(which.stdout.trim()));
  }
  try {
    for (const version of readdirSync("/usr/lib/postgresql").sort().reverse()) {
      candidates.push(join("/usr/lib/postgresql", version, "bin"));
    }
  } catch {
    // No packaged PostgreSQL on this machine.
  }
  return candidates.find(
    (dir) => existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl")),
  );
}

const PG_BIN = findPgBin();
// initdb refuses to run as root; on the VM the suite runs as root and the
// postgres system user owns the throwaway cluster instead.
const RUN_AS_POSTGRES =
  typeof process.getuid === "function" &&
  process.getuid() === 0 &&
  spawnSync("id", ["postgres"], { encoding: "utf8" }).status === 0;
const CAN_RUN = Boolean(PG_BIN) && (process.getuid?.() !== 0 || RUN_AS_POSTGRES);

function runPgTool(args, options = {}) {
  const [tool, ...rest] = args;
  const command = join(PG_BIN, tool);
  if (RUN_AS_POSTGRES) {
    const quoted = [command, ...rest]
      .map((part) => `'${String(part).replaceAll("'", "'\\''")}'`)
      .join(" ");
    return execFileSync("su", ["postgres", "-s", "/bin/bash", "-c", quoted], {
      encoding: "utf8",
      timeout: 60000,
      ...options,
    });
  }
  return execFileSync(command, rest, { encoding: "utf8", timeout: 60000, ...options });
}

const PREREQ_SQL = `
  -- Roles are cluster-global, so creation must be idempotent across the
  -- two databases in this throwaway cluster.
  do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
  do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
  do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$;
  alter default privileges in schema public grant all on tables to service_role;
  create schema auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  create or replace function auth.role() returns text language sql stable as $$
    select nullif(current_setting('app.test_role', true), '')
  $$;
  create table workspace_members (
    owner_id text not null, member_user_id uuid not null,
    status text not null, role text not null
  );
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text
      or exists (
        select 1 from workspace_members
        where owner_id = p_owner_id and member_user_id = auth.uid()
          and status = 'active' and role = 'co_owner'
      );
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
  create table forge_projects (
    owner_id text not null, id text not null, name text, primary key (owner_id, id)
  );
  create table forge_work_packages (
    owner_id text not null, id text not null, code text, title text, primary key (owner_id, id)
  );
`;

function migrationSql(file) {
  return readFileSync(join(HERE, "..", "..", "..", "supabase", "migrations", file), "utf8");
}

let workDir;
let socketDir;
let port;
const clients = [];

async function connect(database) {
  const client = new pg.Client({
    host: socketDir,
    port,
    user: "postgres",
    database,
  });
  await client.connect();
  clients.push(client);
  return client;
}

async function asOwnerSession(client, owner) {
  await client.query("set role authenticated");
  await client.query("select set_config('app.test_uid', $1, false)", [owner]);
  await client.query("select set_config('app.test_role', 'authenticated', false)");
}

async function seedTree(admin) {
  await admin.query(
    `insert into cost_codes (owner_id, id, code, name) values
       ('${OWNER_A}', 'a', '10', 'A'), ('${OWNER_A}', 'b', '20', 'B'),
       ('${OWNER_B}', 'x', '10', 'X'), ('${OWNER_B}', 'y', '20', 'Y')`,
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!CAN_RUN)("cost #897 two-session cycle race (real PostgreSQL)", () => {
  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "cost897-pg-"));
    socketDir = workDir;
    port = 21000 + Math.floor(Math.random() * 20000);
    if (RUN_AS_POSTGRES) {
      execFileSync("chown", ["-R", "postgres:postgres", workDir]);
    }
    runPgTool(["initdb", "-D", join(workDir, "data"), "-U", "postgres", "--auth=trust"]);
    runPgTool([
      "pg_ctl", "-D", join(workDir, "data"),
      "-o", `-k ${socketDir} -p ${port} -c listen_addresses=''`,
      "-l", join(workDir, "server.log"), "-w", "start",
    ]);
    const admin = await connect("postgres");
    await admin.query("create database cost897_prefix");
    await admin.query("create database cost897_fixed");
    for (const [database, fixed] of [["cost897_prefix", false], ["cost897_fixed", true]]) {
      const setup = await connect(database);
      await setup.query(PREREQ_SQL);
      await setup.query(migrationSql("20261224120000_forge_cost_codes.sql"));
      await setup.query(migrationSql("20261224130000_forge_cost_transactions_budgets.sql"));
      if (fixed) {
        await setup.query(migrationSql("20261228140000_forge_cost_897_integrity.sql"));
      }
      await seedTree(setup);
    }
  }, 120000);

  afterAll(async () => {
    for (const client of clients.splice(0)) {
      await client.end().catch(() => {});
    }
    if (workDir) {
      try {
        runPgTool(["pg_ctl", "-D", join(workDir, "data"), "-m", "immediate", "-w", "stop"]);
      } catch {
        // Server may already be down; temp dir removal below is the cleanup.
      }
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 120000);

  it("negative control: pre-fix, concurrent A.parent=B and B.parent=A both commit a cycle", async () => {
    const s1 = await connect("cost897_prefix");
    const s2 = await connect("cost897_prefix");
    await asOwnerSession(s1, OWNER_A);
    await asOwnerSession(s2, OWNER_A);
    await s1.query("begin");
    await s1.query("update cost_codes set parent_id = 'b' where id = 'a'");
    await s2.query("begin");
    // Pre-fix this does not block and does not see s1's uncommitted edge.
    await s2.query("update cost_codes set parent_id = 'a' where id = 'b'");
    await s1.query("commit");
    await s2.query("commit");
    const { rows } = await s1.query(
      "select id, parent_id from cost_codes where owner_id = $1 order by id",
      [OWNER_A],
    );
    expect(rows).toEqual([
      { id: "a", parent_id: "b" },
      { id: "b", parent_id: "a" },
    ]);
  }, 60000);

  it("fixed: second reparent blocks on the per-owner lock, then is refused; other owner unblocked", async () => {
    const s1 = await connect("cost897_fixed");
    const s2 = await connect("cost897_fixed");
    const s3 = await connect("cost897_fixed");
    const admin = await connect("cost897_fixed");
    await asOwnerSession(s1, OWNER_A);
    await asOwnerSession(s2, OWNER_A);
    await asOwnerSession(s3, OWNER_B);

    await s1.query("begin");
    await s1.query("update cost_codes set parent_id = 'b' where id = 'a'");

    await s2.query("begin");
    let s2Settled = false;
    const s2Update = s2
      .query("update cost_codes set parent_id = 'a' where id = 'b'")
      .then(
        () => { s2Settled = true; return null; },
        (error) => { s2Settled = true; return error; },
      );

    // Give s2 time to reach the lock; it must still be waiting, with an
    // ungranted advisory lock visible to a third session.
    await sleep(750);
    expect(s2Settled).toBe(false);
    const waiting = await admin.query(
      "select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted",
    );
    expect(waiting.rows[0].n).toBeGreaterThanOrEqual(1);

    // Serialization is per owner: OWNER_B's reparent completes meanwhile.
    await s3.query("begin");
    await s3.query("update cost_codes set parent_id = 'y' where id = 'x'");
    await s3.query("commit");
    expect(s2Settled).toBe(false);

    await s1.query("commit");
    const s2Error = await s2Update;
    expect(s2Error).not.toBeNull();
    expect(s2Error.code).toBe("23514");
    expect(s2Error.message).toMatch(/own ancestor/i);
    await s2.query("rollback");

    const { rows } = await admin.query(
      "select id, parent_id from cost_codes where owner_id = $1 order by id",
      [OWNER_A],
    );
    expect(rows).toEqual([
      { id: "a", parent_id: "b" },
      { id: "b", parent_id: null },
    ]);
  }, 60000);
});
