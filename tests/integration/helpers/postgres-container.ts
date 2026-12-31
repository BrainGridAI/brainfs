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

/**
 * Creates a role for a test and returns the function that drops it. A role this call did not
 * create (its CREATE ROLE failed, for example because another run holds the name) is never
 * dropped: the error goes to the caller and there is no drop function.
 */
export async function createOwnRole(
  name: string,
  shared: SharedTestPostgres = inject("brainfsTestPg"),
): Promise<() => Promise<void>> {
  await adminQuery(shared, `CREATE ROLE ${ident(name)}`);
  return () => adminQuery(shared, `DROP ROLE IF EXISTS ${ident(name)}`);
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
  return hostPsql(db.url, sqlInput, extraArgs);
}

/**
 * Runs the host's psql on a Postgres URL. The password goes through the environment, never argv,
 * and an error is scrubbed of it.
 */
export function hostPsql(url: string, sqlInput: string, extraArgs: string[] = []): string {
  const { target, password } = splitPassword(url);
  try {
    return execFileSync("psql", [target, "-v", "ON_ERROR_STOP=1", ...extraArgs], {
      input: sqlInput,
      encoding: "utf8",
      env: password ? { ...DOCKER_ENV, PGPASSWORD: password } : DOCKER_ENV,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    // A fresh error: the child-process error also keeps raw output in fields such as `output`.
    const { scrub } = describeServer(url);
    const e = err as Error & { stderr?: unknown; stdout?: unknown; status?: unknown };
    const text = (value: unknown) => scrub(typeof value === "string" ? value : "");
    throw Object.assign(new Error(scrub(e.message)), {
      status: e.status,
      stdout: text(e.stdout),
      stderr: text(e.stderr),
    });
  }
}

/**
 * Splits a Postgres URL into the URL psql gets in argv, with no password in its userinfo or
 * query, and the password. The other query options keep their bytes as written.
 */
export function splitPassword(url: string): { target: string; password: string } {
  const u = new URL(url);
  let password = u.password ? decodeURIComponent(u.password) : "";
  u.password = "";
  const kept: string[] = [];
  for (const pair of u.search.replace(/^\?/, "").split("&")) {
    if (!pair) continue;
    // libpq decodes the key too, so an encoded key such as %70assword is the password as well.
    const eq = pair.indexOf("=");
    const rawKey = eq < 0 ? pair : pair.slice(0, eq);
    if (formDecode(rawKey).toLowerCase() === "password") {
      if (!password && eq >= 0) password = formDecode(pair.slice(eq + 1));
    } else kept.push(pair);
  }
  u.search = kept.length ? `?${kept.join("&")}` : "";
  return { target: u.toString(), password };
}

function formDecode(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return text;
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
