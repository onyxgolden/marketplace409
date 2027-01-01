// RentCast PR #996 post-merge fix-forward migration: applies
// 20270101120000 + 180000 + 190000 + 200000 (production order).
//
// PGlite (single connection) proves: all three mutators take the
// advisory canonical lock, first clear on an absent group
// persists a revision witness that fences a pending first
// estimate, and the witness is valueless in the effective view.
//
// The deterministic two-connection PostgreSQL regression spawns
// its own throwaway cluster in a fresh temp directory (PGlite
// cannot model two sessions): hold a manual first insert
// uncommitted, start estimate persistence at expected revision
// 0 (it must wait on the advisory lock), commit the manual set,
// then assert the estimate is history-only/superseded, B and
// revision 1 stand, and clear cannot expose A. Also: two
// concurrent first refreshes, first-clear vs pending estimate,
// and independent properties not blocking each other. On main
// (190000 SQL) the first scenario overwrites B with A at
// revision 1 -- the negative control.
//
// Target isolation (PR #997 post-merge P2): no external database
// URL is ever accepted. FORGE_PG_TEST_URL is refused before any
// connection; the only target is the harness-spawned cluster
// (Unix socket in the temp dir, TCP disabled, uniquely named
// database), identity-verified with SELECT-only queries before
// any fixture DDL. See forgeDisposablePgHarness.js.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  assertNoExternalPgUrl,
  prepareDisposablePgDatabase,
  verifyDisposablePgTarget,
} from "./forgeDisposablePgHarness.js";

const sql = (name) =>
  readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const MIGRATIONS = [
  "20270101120000_forge_rentcast_property_values.sql",
  "20270101180000_forge_rentcast_property_values_fix994.sql",
  "20270101190000_forge_rentcast_property_values_fix995.sql",
  "20270101200000_forge_rentcast_property_values_fix996.sql",
].map(sql);

const OWNER = "11111111-1111-1111-1111-111111111111";
const A = "1 Main St, Orange, TX 77630";
const B = "22 Other St, Orange, TX 77630";

const SETUP_SQL = `
  do $$ begin
    create role authenticated;
  exception when duplicate_object then null; end $$;
  do $$ begin
    create role anon;
  exception when duplicate_object then null; end $$;
  do $$ begin
    create role service_role;
  exception when duplicate_object then null; end $$;
  create schema if not exists auth;
  create or replace function auth.uid() returns uuid language sql stable as $fn$
    select nullif(current_setting('test.uid', true), '')::uuid
  $fn$;
  create table public.workspace_members (
    owner_id text not null,
    member_user_id uuid not null,
    status text not null,
    role text not null default 'read_only',
    permission_overrides jsonb not null default '{}'::jsonb
  );
  create table public.rental_units (
    owner_id text not null,
    id text not null,
    property_id text not null,
    label text not null,
    address_street text,
    address_city text,
    address_state text,
    address_zip text,
    primary key (owner_id, id)
  );
  insert into public.rental_units
    (owner_id, id, property_id, label, address_street, address_city, address_state, address_zip)
  values
    ('${OWNER}', 'u9', 'p9', 'House 9', null, null, null, null),
    ('${OWNER}', 'u10', 'p10', 'House 10', null, null, null, null),
    ('${OWNER}', 'u11', 'p11', 'House 11', null, null, null, null),
    ('${OWNER}', 'u12', 'p12', 'House 12', null, null, null, null),
    ('${OWNER}', 'u13', 'p13', 'House 13', null, null, null, null);
  create or replace function public.resolve_effective_owner_id(p_actor uuid default auth.uid())
  returns text language sql stable security definer
  set search_path = public set row_security = off as $fn$
    select coalesce(
      (select owner_id from public.workspace_members
       where member_user_id = p_actor and status = 'active' limit 1),
      p_actor::text
    );
  $fn$;
  create or replace function public.has_rental_permission(p_owner_id text, p_permission_key text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $fn$
    select p_owner_id = auth.uid()::text;
  $fn$;
`;

let db;

async function asUser(uid, query, params) {
  await db.query(`select set_config('test.uid', $1, false)`, [uid]);
  return db.query(query, params);
}

async function recordEstimate(propertyId, address, cents, expectedRevision) {
  const result = await db.query(
    `select public.forge_property_value_record_estimate(
       $1, $2::uuid, $3, $4, true, $5, null, null, now(), null, $6
     ) as payload`,
    [OWNER, OWNER, propertyId, address, cents, expectedRevision],
  );
  return result.rows[0].payload;
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SETUP_SQL);
  for (const migration of MIGRATIONS) await db.exec(migration);
}, 60000);

afterAll(async () => {
  await db?.close();
});

describe("forge_rentcast_property_values fix996 migration (PGlite)", () => {
  it("all three mutators take the advisory canonical lock", async () => {
    const defs = await db.query(
      `select proname, pg_get_functiondef(oid) as def
         from pg_proc
        where pronamespace = 'public'::regnamespace
          and proname in (
            'forge_property_value_record_estimate',
            'forge_property_value_set_override',
            'forge_property_value_clear_override',
            'forge_property_value_lock_canonical')`,
    );
    const byName = Object.fromEntries(
      defs.rows.map((row) => [row.proname, row.def]),
    );
    for (const name of [
      "forge_property_value_record_estimate",
      "forge_property_value_set_override",
      "forge_property_value_clear_override",
    ]) {
      expect(byName[name]).toContain("forge_property_value_lock_canonical");
    }
    expect(byName.forge_property_value_lock_canonical).toContain(
      "pg_advisory_xact_lock",
    );
    expect(byName.forge_property_value_lock_canonical).toContain(
      "hashtextextended",
    );
    expect(byName.forge_property_value_lock_canonical).toContain(
      "forge_property_values:",
    );
  });

  it("first clear persists a witness that fences the pending first estimate", async () => {
    const cleared = await asUser(
      OWNER,
      `select public.forge_property_value_clear_override('p10') as payload`,
    );
    expect(cleared.rows[0].payload.records).toHaveLength(1);
    const witness = cleared.rows[0].payload.records[0];
    expect(witness.property_id).toBe("p10");
    expect(Number(witness.address_revision)).toBe(1);
    expect(witness.address).toBeNull();
    expect(witness.manual_value_cents).toBeNull();
    expect(witness.estimate_value_cents).toBeNull();

    // Pending first estimate dispatched at revision 0 is fenced.
    const stale = await recordEstimate("p10", A, 25000000, 0);
    expect(stale.superseded).toBe(true);
    expect(stale.records).toHaveLength(1);
    expect(Number(stale.records[0].address_revision)).toBe(1);
    expect(stale.records[0].address).toBeNull();

    // Witness is valueless in the effective view.
    const view = await asUser(
      OWNER,
      `select * from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p10'`,
      [OWNER],
    );
    expect(view.rows[0].effective_value_cents).toBeNull();
    expect(view.rows[0].value_conflict).toBe(false);
    expect(view.rows[0].needs_refresh).toBe(false);

    // Repeated clear bumps monotonically; a refresh dispatched
    // at the current revision still applies.
    const clearedAgain = await asUser(
      OWNER,
      `select public.forge_property_value_clear_override('p10') as payload`,
    );
    expect(
      Number(clearedAgain.rows[0].payload.records[0].address_revision),
    ).toBe(2);
    const applied = await recordEstimate("p10", A, 25000000, 2);
    expect(applied.superseded).toBeUndefined();
    expect(applied.address).toBe(A);
    expect(Number(applied.address_revision)).toBe(3);
  });
});

// --- Disposable-cluster harness (PR #997 P2) ---------------------
// Same throwaway-cluster pattern as costIntegrity897: spawn a
// private PostgreSQL in a fresh temp dir, socket-only. Skips only
// when no PostgreSQL server binaries exist on this machine; an
// external URL is never a substitute (refused, see below).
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
// initdb refuses to run as root; on the VM the suite runs as root
// and the postgres system user owns the throwaway cluster instead.
const RUN_AS_POSTGRES =
  typeof process.getuid === "function" &&
  process.getuid() === 0 &&
  spawnSync("id", ["postgres"], { encoding: "utf8" }).status === 0;
const CAN_RUN_PG =
  Boolean(PG_BIN) && (process.getuid?.() !== 0 || RUN_AS_POSTGRES);

function runPgTool(args) {
  const [tool, ...rest] = args;
  const command = join(PG_BIN, tool);
  if (RUN_AS_POSTGRES) {
    const quoted = [command, ...rest]
      .map((part) => `'${String(part).replaceAll("'", "'\\''")}'`)
      .join(" ");
    return execFileSync("su", ["postgres", "-s", "/bin/bash", "-c", quoted], {
      encoding: "utf8",
      timeout: 60000,
    });
  }
  return execFileSync(command, rest, { encoding: "utf8", timeout: 60000 });
}

describe("forge_rentcast_property_values fix996 PG target isolation", () => {
  it("refuses an external FORGE_PG_TEST_URL before any connection", () => {
    expect(() =>
      assertNoExternalPgUrl({
        FORGE_PG_TEST_URL: "postgres://prod.example.invalid/forge",
      }),
    ).toThrow(/not supported/);
    expect(() => assertNoExternalPgUrl({})).not.toThrow();
    expect(() => assertNoExternalPgUrl({ FORGE_PG_TEST_URL: "" })).not.toThrow();
  });

  it("mock connector: non-disposable target is refused with zero DDL", async () => {
    const queries = [];
    const mockClient = {
      query: async (sqlText) => {
        queries.push(sqlText);
        return {
          rows: [
            {
              database_name: "postgres",
              data_directory: "/var/lib/postgresql/16/main",
              socket_directories: "/var/run/postgresql",
              listen_addresses: "*",
            },
          ],
        };
      },
    };
    await expect(
      prepareDisposablePgDatabase({
        client: mockClient,
        expected: {
          databaseName: "forge_rentcast_997_deadbeef",
          workDir: "/tmp/forge-rentcast-997-xyz",
        },
        setupSql: SETUP_SQL,
        migrations: MIGRATIONS,
      }),
    ).rejects.toThrow(/Refusing non-disposable PostgreSQL target/);
    // Only the SELECT identity proof ran: no DROP / TRUNCATE /
    // CREATE OR REPLACE / migration SQL reached the connector.
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/current_database\(\)/);
    for (const sqlText of queries) {
      expect(sqlText).not.toMatch(
        /\b(drop|truncate|create\s+or\s+replace|create\s+table|alter\s+table)\b/i,
      );
    }
  });

  it("mock connector: ambiguous expected identity is refused with zero queries", async () => {
    const queries = [];
    const mockClient = {
      query: async (sqlText) => {
        queries.push(sqlText);
        return { rows: [{}] };
      },
    };
    await expect(
      verifyDisposablePgTarget(mockClient, {}),
    ).rejects.toThrow(/refusing ambiguous target/);
    expect(queries).toHaveLength(0);
  });
});

describe.skipIf(!CAN_RUN_PG)(
  "forge_rentcast_property_values fix996 two-connection PostgreSQL",
  () => {
    let Client;
    let admin;
    let workDir;
    let port;
    let databaseName;
    const clients = [];

    async function connect(database = databaseName) {
      const client = new Client({
        host: workDir,
        port,
        user: "postgres",
        database,
      });
      await client.connect();
      clients.push(client);
      return client;
    }

    async function manualSet(client, propertyId, cents, address) {
      await client.query(`select set_config('test.uid', $1, false)`, [OWNER]);
      const result = await client.query(
        `select public.forge_property_value_set_override($1, $2, $3, true) as payload`,
        [propertyId, cents, address],
      );
      return result.rows[0].payload;
    }

    function estimate(client, propertyId, address, cents, expected) {
      return client
        .query(
          `select public.forge_property_value_record_estimate(
             $1, $2::uuid, $3, $4, true, $5, null, null, now(), null, $6
           ) as payload`,
          [OWNER, OWNER, propertyId, address, cents, expected],
        )
        .then((result) => result.rows[0].payload);
    }

    // Deterministic lock-wait proof (not a sleep): poll pg_locks
    // until the waiting session shows an ungranted advisory lock.
    async function expectAdvisoryLockWait(waitingClient) {
      // The waiting client is busy running the estimate query (pg
      // queues per-client), so its pid is captured before dispatch
      // via capturePid; never query the waiting client here.
      const pid = waitingClient.__pid;
      if (!pid) throw new Error("capturePid must run before dispatch");
      const deadline = Date.now() + 10000;
      for (;;) {
        const locks = await admin.query(
          `select pid, granted from pg_locks
            where locktype = 'advisory' and not granted
              and database = (select oid from pg_database where datname = current_database())
              and ($1::int is null or pid = $1)`,
          [pid ?? null],
        );
        if (locks.rows.length > 0) return locks.rows[0];
        if (Date.now() > deadline) {
          throw new Error(
            "timed out waiting for ungranted advisory lock in pg_locks",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    async function capturePid(client) {
      const result = await client.query(`select pg_backend_pid() as pid`);
      client.__pid = result.rows[0].pid;
      return client;
    }

    beforeAll(async () => {
      // Fail closed: an external URL is refused, never used.
      assertNoExternalPgUrl();
      ({ Client } = await import("pg"));
      workDir = mkdtempSync(join(tmpdir(), "forge-rentcast-997-pg-"));
      port = 21000 + Math.floor(Math.random() * 20000);
      databaseName = `forge_rentcast_997_${randomBytes(6).toString("hex")}`;
      if (RUN_AS_POSTGRES) {
        execFileSync("chown", ["-R", "postgres:postgres", workDir]);
      }
      runPgTool([
        "initdb", "-D", join(workDir, "data"), "-U", "postgres",
        "--auth=trust", "--encoding=UTF8", "--locale=C.UTF-8",
      ]);
      runPgTool([
        "pg_ctl", "-D", join(workDir, "data"),
        "-o", `-k ${workDir} -p ${port} -c listen_addresses=''`,
        "-l", join(workDir, "server.log"), "-w", "start",
      ]);
      const bootstrap = await connect("postgres");
      await bootstrap.query(`create database "${databaseName}"`);
      admin = await connect();
      // Identity-verified before any fixture DDL; fresh database,
      // so no reset drops are needed or performed.
      await prepareDisposablePgDatabase({
        client: admin,
        expected: { databaseName, workDir },
        setupSql: SETUP_SQL,
        migrations: MIGRATIONS,
      });
    }, 120000);

    afterAll(async () => {
      for (const client of clients.splice(0)) {
        await client.end().catch(() => {});
      }
      if (workDir) {
        try {
          runPgTool([
            "pg_ctl", "-D", join(workDir, "data"),
            "-m", "immediate", "-w", "stop",
          ]);
        } catch {
          // Already down; temp-dir removal is the cleanup.
        }
        rmSync(workDir, { recursive: true, force: true });
      }
    }, 120000);

    it("uncommitted manual first insert fences estimate at expected 0; clear cannot expose A", async () => {
      await admin.query(
        `truncate public.forge_property_values, public.forge_property_value_history`,
      );
      const m = await connect();
      const e = await connect();
      try {
        await m.query("begin");
        const manual = await manualSet(m, "p9", 35000000, B);
        expect(manual.address).toBe(B);
        expect(Number(manual.address_revision)).toBe(1);
        // Estimate persistence dispatched at revision 0 must wait
        // for the manual transaction, not read an absent group.
        await capturePid(e);
        const pending = estimate(e, "p9", A, 25000000, 0);
        await expectAdvisoryLockWait(e);
        await m.query("commit");
        const result = await pending;
        expect(result.superseded).toBe(true);
        expect(result.records).toHaveLength(1);
        expect(result.records[0].address).toBe(B);
        expect(Number(result.records[0].manual_value_cents)).toBe(35000000);
        expect(Number(result.records[0].address_revision)).toBe(1);

        const row = await admin.query(
          `select * from public.forge_property_values
            where owner_id = $1 and property_id = 'p9'`,
          [OWNER],
        );
        expect(row.rows[0].address).toBe(B);
        expect(row.rows[0].estimate_value_cents).toBeNull();
        expect(Number(row.rows[0].address_revision)).toBe(1);

        await admin.query(`select set_config('test.uid', $1, false)`, [OWNER]);
        const cleared = await admin.query(
          `select public.forge_property_value_clear_override('p9') as payload`,
        );
        expect(cleared.rows[0].payload.records[0].address).toBe(B);
        const view = await admin.query(
          `select * from public.forge_property_values_effective
            where owner_id = $1 and property_id = 'p9'`,
          [OWNER],
        );
        expect(view.rows[0].current_address).toBe(B);
        expect(view.rows[0].effective_value_cents).toBeNull();
      } finally {
        await m.end();
        await e.end();
      }
    }, 30000);

    it("two concurrent first refreshes: second is superseded, revision stays 1", async () => {
      await admin.query(
        `truncate public.forge_property_values, public.forge_property_value_history`,
      );
      const e1 = await connect();
      const e2 = await connect();
      try {
        await e1.query("begin");
        const first = await estimate(e1, "p11", A, 25000000, 0);
        expect(first.superseded).toBeUndefined();
        expect(Number(first.address_revision)).toBe(1);
        await capturePid(e2);
        const pending = estimate(e2, "p11", A, 26000000, 0);
        await expectAdvisoryLockWait(e2);
        await e1.query("commit");
        const second = await pending;
        expect(second.superseded).toBe(true);
        const row = await admin.query(
          `select * from public.forge_property_values
            where owner_id = $1 and property_id = 'p11'`,
          [OWNER],
        );
        expect(Number(row.rows[0].estimate_value_cents)).toBe(25000000);
        expect(Number(row.rows[0].address_revision)).toBe(1);
      } finally {
        await e1.end();
        await e2.end();
      }
    }, 30000);

    it("first clear vs pending first estimate: witness fences it", async () => {
      await admin.query(
        `truncate public.forge_property_values, public.forge_property_value_history`,
      );
      const c = await connect();
      const e = await connect();
      try {
        await c.query("begin");
        await c.query(`select set_config('test.uid', $1, false)`, [OWNER]);
        const cleared = await c.query(
          `select public.forge_property_value_clear_override('p12') as payload`,
        );
        expect(
          Number(cleared.rows[0].payload.records[0].address_revision),
        ).toBe(1);
        await capturePid(e);
        const pending = estimate(e, "p12", A, 25000000, 0);
        await expectAdvisoryLockWait(e);
        await c.query("commit");
        const result = await pending;
        expect(result.superseded).toBe(true);
        const row = await admin.query(
          `select * from public.forge_property_values
            where owner_id = $1 and property_id = 'p12'`,
          [OWNER],
        );
        expect(row.rows[0].address).toBeNull();
        expect(row.rows[0].estimate_value_cents).toBeNull();
        expect(Number(row.rows[0].address_revision)).toBe(1);
      } finally {
        await c.end();
        await e.end();
      }
    }, 30000);

    it("independent property is not blocked by another property's lock", async () => {
      await admin.query(
        `truncate public.forge_property_values, public.forge_property_value_history`,
      );
      const m = await connect();
      const e = await connect();
      try {
        await m.query("begin");
        await manualSet(m, "p12", 35000000, B);
        const result = await Promise.race([
          estimate(e, "p13", A, 25000000, 0),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("blocked")), 5000),
          ),
        ]);
        expect(result.superseded).toBeUndefined();
        expect(result.address).toBe(A);
        await m.query("commit");
      } finally {
        await m.end();
        await e.end();
      }
    }, 30000);
  },
);
