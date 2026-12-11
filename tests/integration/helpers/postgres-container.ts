import { execFileSync } from "node:child_process";
import pg from "pg";
import { inject } from "vitest";
import {
  DOCKER_ENV,
  describeServer,
  ident,
  newTestDatabaseName,
  type SharedTestPostgres,
  withDatabase,
} from "./global-setup-postgres.js";

export { DOCKER_ENV };

/** One test file's own database on the run's shared Postgres server. */
export interface TestDatabase {
  /** The shared container, or null when BRAINFS_TEST_PG_URL names the server. */
  containerId: string | null;
  url: string;
  dbName: string;
}

async function adminQuery(shared: SharedTestPostgres, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: shared.adminUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/**
 * Gives the calling test file its own database on the run's shared server
 * (helpers/global-setup-postgres.ts). It is a clone of the migrated template, or an empty
 * database with `empty: true`. The name is kept from when each file started its own container.
 */
export async function startTestPostgresContainer(
  opts: { empty?: boolean; shared?: SharedTestPostgres } = {},
): Promise<TestDatabase> {
  const shared = opts.shared ?? inject("brainfsTestPg");
  if (!shared) {
    throw new Error(
      "no shared test Postgres: run this file in the vitest integration project, whose globalSetup provides it",
    );
  }
  const dbName = newTestDatabaseName();
  await adminQuery(
    shared,
    opts.empty
      ? `CREATE DATABASE ${ident(dbName)} TEMPLATE template0`
      : `CREATE DATABASE ${ident(dbName)} TEMPLATE ${ident(shared.template)}`,
  );
  return {
    containerId: shared.containerId,
    url: withDatabase(shared.adminUrl, dbName),
    dbName,
  };
}

/** Drops a test file's database, ending any connection that a handle still holds. */
export async function dropTestDatabase(
  db: TestDatabase | null | undefined,
  shared: SharedTestPostgres = inject("brainfsTestPg"),
): Promise<void> {
  if (!db) return;
  await adminQuery(shared, `DROP DATABASE IF EXISTS ${ident(db.dbName)} WITH (FORCE)`);
}

/**
 * Runs psql on a test file's database: inside the shared container when the run owns it, with the
 * host's psql otherwise.
 */
export function runTestPsql(db: TestDatabase, sqlInput: string, extraArgs: string[] = []): string {
  if (db.containerId) {
    return execFileSync(
      "docker",
      [
        "exec",
        "-i",
        db.containerId,
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "postgres",
        "-d",
        db.dbName,
        ...extraArgs,
      ],
      { input: sqlInput, encoding: "utf8", env: DOCKER_ENV, stdio: ["pipe", "pipe", "pipe"] },
    );
  }
  // The password goes through the environment, never argv, and an error is scrubbed of it.
  const target = new URL(db.url);
  const password = target.password
    ? decodeURIComponent(target.password)
    : (target.searchParams.get("password") ?? "");
  target.password = "";
  target.searchParams.delete("password");
  try {
    return execFileSync("psql", [target.toString(), "-v", "ON_ERROR_STOP=1", ...extraArgs], {
      input: sqlInput,
      encoding: "utf8",
      env: password ? { ...DOCKER_ENV, PGPASSWORD: password } : DOCKER_ENV,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    const { scrub } = describeServer(db.url);
    const e = err as Error & { stderr?: unknown; stdout?: unknown };
    e.message = scrub(e.message);
    if (typeof e.stderr === "string") e.stderr = scrub(e.stderr);
    if (typeof e.stdout === "string") e.stdout = scrub(e.stdout);
    throw e;
  }
}

/** Remove a container and ignore errors (it may already be gone). */
export function removeContainer(containerId: string): void {
  try {
    execFileSync("docker", ["rm", "-f", "-v", containerId], { stdio: "ignore", env: DOCKER_ENV });
  } catch {
    // the container is already gone
  }
}
