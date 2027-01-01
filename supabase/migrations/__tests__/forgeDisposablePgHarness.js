// Fail-closed target isolation for destructive PostgreSQL migration
// regressions (PR #997 post-merge P2).
//
// The two-connection RentCast regression must never run its fixture
// DDL against a database supplied by URL: a copied production or
// shared/staging URI in a test variable would otherwise be dropped
// and recreated before any assertion could notice. The only
// supported target is a throwaway cluster the harness itself spawns
// in a fresh temp directory, listening on a Unix socket inside that
// directory with TCP disabled, holding one uniquely named database.
//
// These helpers enforce that contract before any DDL:
//   - assertNoExternalPgUrl refuses the legacy FORGE_PG_TEST_URL
//     outright (no connection is even attempted).
//   - verifyDisposablePgTarget proves, with SELECT-only identity
//     queries, that the connected database is the uniquely named
//     database inside the harness-owned cluster (data directory and
//     socket directory under the temp work dir, listen_addresses
//     empty). Any mismatch throws before setup/migration SQL runs.
//   - prepareDisposablePgDatabase sequences verify-then-DDL so the
//     ordering is testable with a mock connector.

export function assertNoExternalPgUrl(env = process.env) {
  if (env.FORGE_PG_TEST_URL) {
    throw new Error(
      "FORGE_PG_TEST_URL is not supported: the RentCast two-connection " +
        "regression only runs against a harness-spawned disposable " +
        "PostgreSQL cluster. Unset FORGE_PG_TEST_URL; external " +
        "database URLs are refused before any connection or DDL.",
    );
  }
}

const IDENTITY_SQL = `
  select current_database() as database_name,
         current_setting('data_directory') as data_directory,
         current_setting('unix_socket_directories') as socket_directories,
         current_setting('listen_addresses') as listen_addresses
`;

function isUnderDir(path, dir) {
  if (!path || !dir) return false;
  const normalizedPath = String(path).replace(/\/+$/, "");
  const normalizedDir = String(dir).replace(/\/+$/, "");
  return (
    normalizedPath === normalizedDir ||
    normalizedPath.startsWith(`${normalizedDir}/`)
  );
}

export async function verifyDisposablePgTarget(client, expected) {
  const { databaseName, workDir } = expected ?? {};
  if (!databaseName || !workDir) {
    throw new Error(
      "Disposable PG target verification requires the harness-generated " +
        "database name and work directory; refusing ambiguous target.",
    );
  }
  // SELECT-only: identity proof must complete before any DDL.
  const result = await client.query(IDENTITY_SQL);
  const row = result.rows?.[0] ?? {};
  const socketDirs = String(row.socket_directories ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const problems = [];
  if (row.database_name !== databaseName) {
    problems.push(
      `database is ${JSON.stringify(row.database_name)}, expected harness-generated ${JSON.stringify(databaseName)}`,
    );
  }
  if (!isUnderDir(row.data_directory, workDir)) {
    problems.push(
      `data_directory ${JSON.stringify(row.data_directory)} is not under harness work dir ${JSON.stringify(workDir)}`,
    );
  }
  if (!socketDirs.some((dir) => isUnderDir(dir, workDir))) {
    problems.push(
      `unix_socket_directories ${JSON.stringify(row.socket_directories)} is not under harness work dir ${JSON.stringify(workDir)}`,
    );
  }
  if (String(row.listen_addresses ?? "").trim() !== "") {
    problems.push(
      `listen_addresses ${JSON.stringify(row.listen_addresses)} is not empty (TCP must be disabled)`,
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `Refusing non-disposable PostgreSQL target before any DDL: ${problems.join("; ")}`,
    );
  }
  return row;
}

export async function prepareDisposablePgDatabase({
  client,
  expected,
  setupSql,
  migrations,
}) {
  await verifyDisposablePgTarget(client, expected);
  // Only reached for the verified harness-owned disposable database.
  await client.query(setupSql);
  for (const migration of migrations) {
    await client.query(migration);
  }
}
