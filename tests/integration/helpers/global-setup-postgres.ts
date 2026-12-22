// One Postgres server for the whole integration run (BFS shared test Postgres).
//
// Local run: the setup starts the container `brainfs-test-pg` from pgvector/pgvector:pg17 with
// test-only settings (fsync, synchronous_commit and full_page_writes off), or reuses it when it
// already runs. It never removes it: a run in another worktree may use it at the same time.
// Reset it with `docker rm -f -v brainfs-test-pg`.
//
// Other server: set BRAINFS_TEST_PG_URL (older name: TEST_DATABASE_URL) to a Postgres URL whose
// role may CREATE DATABASE, for example a CI service. The setup then calls no Docker.
//
// The setup migrates one template database for the current migration files with the built CLI
// (`brainfs migrate --with-search`), and each test file clones it into its own database through
// startTestPostgresContainer (helpers/postgres-container.ts).

import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import type { TestProject } from "vitest/node";

const execFileAsync = promisify(execFile);

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const MIGRATIONS_DIR = join(REPO_ROOT, "migrations");
export const CONTAINER_NAME = "brainfs-test-pg";
export const IMAGE = "pgvector/pgvector:pg17";
/** A file database older than this belongs to a run that crashed (K1). */
export const STALE_DB_MS = 6 * 60 * 60 * 1000;
/** How long the setup waits for the server to answer (K6). */
export const READY_TIMEOUT_MS = 60_000;
/** The bound of one connection attempt, so a stalled handshake cannot pass K6. */
export const ATTEMPT_TIMEOUT_MS = 5_000;
export const TEST_SERVER_SETTINGS = [
  "fsync=off",
  "synchronous_commit=off",
  "full_page_writes=off",
  // A BrainFs handle keeps its pool until it is collected, so one file can hold many clients.
  "max_connections=500",
  "track_activity_query_size=8192",
];

export const DOCKER_ENV = {
  ...process.env,
  PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

export interface SharedTestPostgres {
  /** A URL of the server's `postgres` database (or the URL the environment named). */
  adminUrl: string;
  /** The container this setup owns, or null for a server named by the environment. */
  containerId: string | null;
  /** Whether that container already ran when the setup began; null for a named server. */
  containerWasRunning: boolean | null;
  /** When the setup began, in epoch seconds with a fraction: where the start log begins. */
  startedAt: number;
  /** The `State.StartedAt` of the container when the setup had it ready; null for a named server. */
  containerStartedAt: string | null;
  /** The files of the run's start recorder (R11), or null for a named server. */
  startLog: string | null;
  startErrorLog: string | null;
  /** The template database of the current migration files. */
  template: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    brainfsTestPg: SharedTestPostgres;
  }
}

/** Runs a command, as the setup's only way into Docker (a test replaces it to watch the calls). */
export type DockerRunner = (args: string[]) => string;

export const realDocker: DockerRunner = (args) =>
  execFileSync("docker", args, { encoding: "utf8", env: DOCKER_ENV, stdio: "pipe" }).trim();

/** A Docker runner whose each command fails after `timeoutMs`, for calls that must never hang. */
export function boundedDocker(timeoutMs: number): DockerRunner {
  return (args) =>
    execFileSync("docker", args, {
      encoding: "utf8",
      env: DOCKER_ENV,
      stdio: "pipe",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    }).trim();
}

/** The URL with its password removed, also a `password` query parameter, for messages. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    if (u.searchParams.has("password")) u.searchParams.set("password", "***");
    return u.toString();
  } catch {
    return "<unparseable Postgres URL>";
  }
}

/** The URL of another database on the same server. */
export function withDatabase(url: string, dbName: string): string {
  const u = new URL(url);
  u.pathname = `/${dbName}`;
  return u.toString();
}

/** The template name for these migration files: it changes when any byte of any file does. */
export function templateNameFor(migrationsDir: string = MIGRATIONS_DIR): string {
  const hash = createHash("sha256");
  for (const file of readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    hash.update(file);
    hash.update("\0");
    hash.update(readFileSync(join(migrationsDir, file)));
    hash.update("\0");
  }
  return `brainfs_tpl_${hash.digest("hex").slice(0, 12)}`;
}

/** A new file database name: `brainfs_t_<epoch seconds>_<8 hex>`, so the sweep reads its age. */
export function newTestDatabaseName(now: number = Date.now()): string {
  return `brainfs_t_${Math.floor(now / 1000)}_${randomBytes(4).toString("hex")}`;
}

export const TEST_DB_PATTERN = /^brainfs_t_(\d{10})_[0-9a-f]{8}$/;

/** The quoted identifier of a database name made by this module. */
export function ident(name: string): string {
  if (!/^[a-z0-9_]+$/.test(name)) {
    throw new Error(`refusing an unexpected database name: ${name}`);
  }
  return `"${name}"`;
}

/** Waits until the server answers `SELECT 1`, or fails with a message that holds no password. */
export async function waitForServer(
  adminUrl: string,
  timeoutMs: number = READY_TIMEOUT_MS,
): Promise<void> {
  const target = describeServer(adminUrl);
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    // One bound for the handshake and the query together, and never past the overall deadline.
    const bound = Math.max(250, Math.min(ATTEMPT_TIMEOUT_MS, deadline - Date.now()));
    const client = new pg.Client({ connectionString: adminUrl });
    client.on("error", () => {});
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          await client.connect();
          await client.query("SELECT 1");
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${bound} ms`)), bound);
        }),
      ]);
      clearTimeout(timer);
      await client.end();
      return;
    } catch (err) {
      clearTimeout(timer);
      last = (err as Error).message;
      // A stalled connection is dropped without waiting for its goodbye.
      (
        client as unknown as { connection?: { stream?: { destroy(): void } } }
      ).connection?.stream?.destroy();
      void client.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(
    `test Postgres at ${target.hostPort} did not answer within ${Math.round(timeoutMs / 1000)}s (${
      target.redacted
    }): ${target.scrub(last)}`,
  );
}

/** Host and port of a server URL for messages, or a parse failure that holds no password. */
export function describeServer(url: string): {
  hostPort: string;
  redacted: string;
  scrub: (text: string) => string;
} {
  let u: URL;
  try {
    u = new URL(url);
    if (!/^postgres(ql)?:$/.test(u.protocol) || !u.hostname) throw new Error("not a Postgres URL");
  } catch {
    throw new Error(
      "BRAINFS_TEST_PG_URL (or TEST_DATABASE_URL) is not a Postgres URL such as postgres://user:password@host:5432/postgres",
    );
  }
  const secrets = [
    u.password ? decodeURIComponent(u.password) : "",
    u.searchParams.get("password") ?? "",
  ].filter(Boolean);
  return {
    hostPort: `${u.hostname}:${u.port || "5432"}`,
    redacted: redactUrl(url),
    scrub: (text) => secrets.reduce((t, secret) => t.replaceAll(secret, "***"), text),
  };
}

/** Refuses a container of the same name that this setup did not create. */
function assertOwnLabel(docker: DockerRunner): void {
  const label = docker([
    "inspect",
    "-f",
    '{{index .Config.Labels "brainfs.test-pg"}}',
    CONTAINER_NAME,
  ]);
  if (label !== "1") {
    throw new Error(
      `a container named ${CONTAINER_NAME} exists that the test setup did not create; reset it with \`docker rm -f -v ${CONTAINER_NAME}\` and run again`,
    );
  }
}

/** Starts the stopped container; a failed start is fine when another run started it meanwhile. */
function startOrJoin(docker: DockerRunner): void {
  try {
    docker(["start", CONTAINER_NAME]);
  } catch (err) {
    if (docker(["inspect", "-f", "{{.State.Running}}", CONTAINER_NAME]) !== "true") throw err;
  }
}

/** Starts `brainfs-test-pg`, or reuses it, and returns its id and admin URL. */
export function ensureContainer(docker: DockerRunner = realDocker): {
  containerId: string;
  adminUrl: string;
  wasRunning: boolean;
} {
  let running: string | null = null;
  try {
    running = docker(["inspect", "-f", "{{.State.Running}}", CONTAINER_NAME]);
  } catch {
    running = null;
  }
  if (running !== null) assertOwnLabel(docker);
  if (running === "false") {
    startOrJoin(docker);
  } else if (running === null) {
    try {
      docker([
        "run",
        "-d",
        "--name",
        CONTAINER_NAME,
        "--label",
        "brainfs.test-pg=1",
        "-e",
        "POSTGRES_USER=postgres",
        "-e",
        "POSTGRES_PASSWORD=postgres",
        "-e",
        "POSTGRES_DB=postgres",
        "-p",
        "127.0.0.1::5432",
        IMAGE,
        ...TEST_SERVER_SETTINGS.flatMap((s) => ["-c", s]),
      ]);
    } catch (err) {
      // Another run created it between our inspect and our run: use theirs.
      if (!/already in use|Conflict/i.test(String((err as { stderr?: unknown }).stderr ?? err))) {
        throw err;
      }
      if (docker(["inspect", "-f", "{{.State.Running}}", CONTAINER_NAME]) === "false") {
        startOrJoin(docker);
      }
    }
  }
  const containerId = docker(["inspect", "-f", "{{.Id}}", CONTAINER_NAME]);
  // A run that lost the name race may get here before the winner's container publishes its port.
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let hostPort: string | undefined;
  let portLine = "";
  while (!hostPort) {
    try {
      portLine = docker(["port", CONTAINER_NAME, "5432/tcp"]).split("\n")[0] ?? "";
      hostPort = portLine.split(":").pop()?.trim() || undefined;
    } catch (err) {
      portLine = String((err as Error).message);
    }
    if (!hostPort) {
      if (Date.now() > deadline) {
        throw new Error(`failed to resolve the mapped port of ${CONTAINER_NAME}: ${portLine}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
  return {
    containerId,
    adminUrl: `postgres://postgres:postgres@127.0.0.1:${hostPort}/postgres`,
    wasRunning: running === "true",
  };
}

/** A live `docker events` stream of the Postgres image's container starts, for R11 (AC18). */
export interface StartRecorder {
  /** The file that receives one line per event: type|id|name|image|action. */
  log: string;
  /** The file that receives the stream's own errors; empty while the stream is healthy. */
  errorLog: string;
  pid: number | null;
  stop: () => void;
}

/**
 * Streams container starts (and volume creates, for the barrier of `syncStartRecorder`) into a
 * file. The setup syncs it before it touches Docker, so every start of the run arrives live and
 * none depends on Docker's short event history; `--until` ends a stream that a crashed run never
 * stopped.
 */
export function recordContainerStarts(): StartRecorder {
  const since = Date.now() / 1000;
  const base = join(tmpdir(), `brainfs-test-pg-events-${randomBytes(6).toString("hex")}`);
  const log = `${base}.log`;
  const errorLog = `${base}.err`;
  const out = openSync(log, "a");
  const err = openSync(errorLog, "a");
  const child = spawn(
    "docker",
    [
      "events",
      "--since",
      since.toFixed(3),
      "--until",
      String(Math.ceil(since + STALE_DB_MS / 1000)),
      "--filter",
      "type=container",
      "--filter",
      "type=volume",
      "--filter",
      "event=start",
      "--filter",
      "event=create",
      "--format",
      // The action goes last: only it may hold a separator.
      "{{.Type}}|{{.Actor.ID}}|{{.Actor.Attributes.name}}|{{.Actor.Attributes.image}}|{{.Action}}",
    ],
    { env: DOCKER_ENV, stdio: ["ignore", out, err] },
  );
  closeSync(out);
  closeSync(err);
  let stopped = false;
  // A failed spawn (for example EAGAIN) is a recorded error, never an unhandled crash.
  child.on("error", (e) => {
    if (!stopped) appendFileSync(errorLog, `spawn failed: ${e.message}\n`);
  });
  child.on("exit", (code, signal) => {
    if (!stopped) appendFileSync(errorLog, `exited: ${code ?? signal}\n`);
  });
  child.unref();
  return {
    log,
    errorLog,
    pid: child.pid ?? null,
    stop: () => {
      stopped = true;
      child.kill("SIGTERM");
      removeBarrierVolumes();
      rmSync(log, { force: true });
      rmSync(errorLog, { force: true });
    },
  };
}

/**
 * Waits until the stream has caught up with Docker: it creates a throwaway volume and waits for
 * its event in the log. Each event Docker recorded before that create is then in the log. A
 * stream that does not see its barrier in time writes that to its error log.
 */
export async function syncStartRecorder(
  recorder: Pick<StartRecorder, "log" | "errorLog">,
  timeoutMs = 15_000,
  // Each Docker call is bounded too, so a daemon that stops answering cannot hang the run.
  docker: DockerRunner = boundedDocker(10_000),
): Promise<boolean> {
  const barrier = `brainfs-test-pg-barrier-${randomBytes(6).toString("hex")}`;
  try {
    docker(["volume", "create", "--label", "brainfs.test-pg-barrier=1", barrier]);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const text = existsSync(recorder.log) ? readFileSync(recorder.log, "utf8") : "";
      if (text.includes(`volume|${barrier}|`)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    appendFileSync(
      recorder.errorLog,
      `the stream did not record barrier ${barrier} in ${timeoutMs} ms\n`,
    );
    return false;
  } catch (err) {
    appendFileSync(recorder.errorLog, `barrier ${barrier} failed: ${(err as Error).message}\n`);
    return false;
  } finally {
    pendingBarriers.add(barrier);
    removeBarrierVolumes(docker);
  }
}

/** The name of a barrier volume, as syncStartRecorder makes it. */
export const BARRIER_NAME = /^brainfs-test-pg-barrier-[0-9a-f]{12}$/;

/** Barrier volumes whose removal has not succeeded yet; each later barrier and stop retries. */
const pendingBarriers = new Set<string>();

/** The barrier volumes still waiting for removal, for tests. */
export function pendingBarrierVolumes(): string[] {
  return [...pendingBarriers];
}

/**
 * Removes the barrier volumes of this process, and with `sweep` every labelled barrier volume a
 * crashed run left. A barrier's event fires at its create, so removing another run's barrier
 * never hides an event from it.
 */
export function removeBarrierVolumes(
  docker: DockerRunner = boundedDocker(10_000),
  sweep = false,
): void {
  if (sweep) {
    try {
      const left = docker(["volume", "ls", "-q", "--filter", "label=brainfs.test-pg-barrier=1"]);
      // Only a volume with both the label and a barrier's own name: never another volume.
      for (const name of left.split("\n").map((n) => n.trim())) {
        if (BARRIER_NAME.test(name)) pendingBarriers.add(name);
      }
    } catch {
      // a listing that fails leaves the sweep to the next run
    }
  }
  for (const name of [...pendingBarriers]) {
    try {
      docker(["volume", "rm", "-f", name]);
      pendingBarriers.delete(name);
    } catch {
      // kept in pendingBarriers: the next barrier or the stop retries it
    }
  }
}

/** The names of the Postgres image containers that started, from a recorder log. */
export function recordedStarts(logText: string): string[] {
  const names: string[] = [];
  for (const line of logText.split("\n")) {
    const [type, , name, image, ...action] = line.trim().split("|");
    if (type === "container" && image === IMAGE && action.join("|") === "start" && name) {
      names.push(name);
    }
  }
  return names;
}

/**
 * Why the run broke R11 so far, or null. Another `brainfs-` container of the image never may
 * start (the cloud benchmark's own `brainfs-cloud-bench-` container is out, D2). The shared
 * container may start once when the setup found it absent or stopped; when the setup found it
 * running, its start time must not change. The rule compares no event time with the host clock.
 */
export function containerStartViolation(
  shared: SharedTestPostgres,
  docker: DockerRunner = realDocker,
): string | null {
  if (shared.containerId === null || shared.startLog === null || shared.startErrorLog === null) {
    return null;
  }
  const streamError = existsSync(shared.startErrorLog)
    ? readFileSync(shared.startErrorLog, "utf8").trim()
    : "the error log is gone";
  if (streamError) return `the docker events stream failed, so no count holds: ${streamError}`;
  const starts = recordedStarts(
    existsSync(shared.startLog) ? readFileSync(shared.startLog, "utf8") : "",
  ).filter((name) => name.startsWith("brainfs-") && !name.startsWith("brainfs-cloud-bench-"));
  const others = starts.filter((name) => name !== CONTAINER_NAME);
  if (others.length > 0) {
    return `a test started its own Postgres container (${others.join(", ")}); if another brainfs run on an older branch was active, run again when it ends`;
  }
  const own = starts.length;
  if (shared.containerWasRunning) {
    const now = docker(["inspect", "-f", "{{.State.StartedAt}}", CONTAINER_NAME]);
    if (now !== shared.containerStartedAt) {
      return `${CONTAINER_NAME} started again during the run (${shared.containerStartedAt} became ${now})`;
    }
  } else if (own > 1) {
    return `${CONTAINER_NAME} started ${own} times during the run; at most 1 may start`;
  }
  return null;
}

/** Drops each file database older than `maxAgeMs`; a younger one may belong to a running file. */
export async function sweepStaleDatabases(
  adminUrl: string,
  now: number = Date.now(),
  maxAgeMs: number = STALE_DB_MS,
): Promise<string[]> {
  const client = new pg.Client({ connectionString: adminUrl });
  client.on("error", () => {});
  await client.connect();
  const dropped: string[] = [];
  try {
    const { rows } = await client.query<{ datname: string }>(
      `SELECT datname FROM pg_database
        WHERE datname LIKE 'brainfs\\_t\\_%'
          AND datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)`,
    );
    for (const { datname } of rows) {
      const m = TEST_DB_PATTERN.exec(datname);
      if (!m) continue;
      if (now - Number(m[1]) * 1000 <= maxAgeMs) continue;
      await client.query(`DROP DATABASE IF EXISTS ${ident(datname)} WITH (FORCE)`);
      dropped.push(datname);
    }
  } finally {
    await client.end();
  }
  return dropped;
}

/** The built CLI that migrates the template. */
export function brainfsCliPath(): string {
  const targetDir = process.env.BRAINFS_TEST_TARGET_DIR ?? join(REPO_ROOT, "target");
  return join(targetDir, "debug/brainfs");
}

/** Applies every migration, with search, to the database at `url`. */
export type TemplateMigrator = (url: string) => Promise<void>;

export const cliMigrator: TemplateMigrator = async (url) => {
  const bin = brainfsCliPath();
  if (!existsSync(bin)) {
    throw new Error(`Missing ${bin}; run \`node scripts/rust-gate.mjs build\` first`);
  }
  // The URL goes through the environment, not argv: a failed command's message repeats its
  // argv, and argv is visible to other users of the machine while it runs.
  try {
    await execFileAsync(bin, ["migrate", "--with-search"], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, BRAINFS_DATABASE_URL: url, DATABASE_URL: "" },
    });
  } catch (err) {
    const e = err as Error & { stderr?: string; code?: unknown; signal?: unknown };
    const server = describeServer(url);
    throw new Error(
      `brainfs migrate of the test template failed on ${server.redacted} (exit ${String(
        e.code ?? e.signal ?? "?",
      )}): ${server.scrub(String(e.stderr || e.message)).trim()}`,
    );
  }
};

/**
 * Opt-in migrations that `brainfs migrate --with-search` never applies: row-level security runs
 * only with `--with-rls` (crates/brainfs-core/src/store.rs `RLS_MIGRATION_VERSION`).
 */
export const OPT_IN_MIGRATIONS: readonly string[] = ["20261207145519_workspace_rls"];

/** The migration versions the template holds: the files of `migrationsDir`, in order, less the opt-in ones. */
export function migrationVersions(migrationsDir: string = MIGRATIONS_DIR): string[] {
  return readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => f.replace(/\.sql$/, ""))
    .filter((v) => !OPT_IN_MIGRATIONS.includes(v));
}

/** The comment a complete template carries: the versions its migration read back. */
export function templateComment(versions: string[]): string {
  return `brainfs test template: ${versions.join(",")}`;
}

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Builds the template `name` once. The advisory lock is taken in the server's `postgres` database,
 * because advisory locks are local to a database and two runs may name different databases. A
 * template is complete only when it is marked, refuses connections and holds every version, so a
 * build that stopped half way is built again.
 */
export async function ensureTemplate(
  adminUrl: string,
  name: string,
  migrate: TemplateMigrator = cliMigrator,
  expected: string[] = migrationVersions(),
): Promise<{ built: boolean }> {
  return withClient(withDatabase(adminUrl, "postgres"), async (client) => {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [name]);
    try {
      const { rows } = await client.query<{
        datistemplate: boolean;
        datallowconn: boolean;
        comment: string | null;
      }>(
        `SELECT datistemplate, datallowconn, shobj_description(oid, 'pg_database') AS comment
           FROM pg_database WHERE datname = $1`,
        [name],
      );
      const row = rows[0];
      if (row?.datistemplate && !row.datallowconn && row.comment === templateComment(expected)) {
        return { built: false };
      }
      if (row) {
        await client.query(`ALTER DATABASE ${ident(name)} WITH IS_TEMPLATE false`);
        await client.query(`DROP DATABASE ${ident(name)} WITH (FORCE)`);
      }
      await client.query(`CREATE DATABASE ${ident(name)} TEMPLATE template0`);
      const templateUrl = withDatabase(adminUrl, name);
      await migrate(templateUrl);
      const installed = await withClient(templateUrl, async (t) => {
        try {
          return (
            await t.query<{ version: string }>("SELECT version FROM fs_schema_migrations")
          ).rows.map((r) => r.version);
        } catch {
          return []; // no ledger at all: every version is missing
        }
      });
      const missing = expected.filter((v) => !installed.includes(v));
      if (missing.length > 0) {
        throw new Error(
          `the migrated template ${name} lacks ${missing.join(", ")}: the built CLI is older than migrations/; rebuild it with \`node scripts/rust-gate.mjs build\``,
        );
      }
      await client.query(
        `ALTER DATABASE ${ident(name)} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`,
      );
      await client.query(
        `COMMENT ON DATABASE ${ident(name)} IS '${templateComment(expected).replaceAll("'", "''")}'`,
      );
      // End any connection the migration left, so a clone never meets "being accessed by others".
      await client.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1",
        [name],
      );
      return { built: true };
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [name]).catch(() => {});
    }
  });
}

/** Reads `KEY=value` lines; an empty value counts as unset. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m?.[1]) continue;
    out[m[1]] = (m[2] ?? "").replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

/**
 * The server URL that the environment names (R6): BRAINFS_TEST_PG_URL, then its older name
 * TEST_DATABASE_URL, from the process environment and then `.env.test.local`. Null means Docker.
 */
export function externalServerUrl(
  env: NodeJS.ProcessEnv = process.env,
  envFileText: string | null = readEnvTestLocal(),
): string | null {
  const file = envFileText ? parseEnvFile(envFileText) : {};
  for (const source of [env, file]) {
    for (const key of ["BRAINFS_TEST_PG_URL", "TEST_DATABASE_URL"]) {
      const value = source[key]?.trim();
      if (value) return value;
    }
  }
  return null;
}

function readEnvTestLocal(): string | null {
  const path = join(REPO_ROOT, ".env.test.local");
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** Fails when a server this setup owns runs with a test-only setting on (R5). */
export async function assertTestSettings(adminUrl: string): Promise<void> {
  const on = await withClient(adminUrl, async (client) => {
    const bad: string[] = [];
    for (const name of ["fsync", "synchronous_commit", "full_page_writes"]) {
      const { rows } = await client.query<Record<string, string>>(`SHOW ${name}`);
      if (rows[0]?.[name] !== "off") bad.push(`${name}=${rows[0]?.[name]}`);
    }
    return bad;
  });
  if (on.length > 0) {
    throw new Error(
      `${CONTAINER_NAME} runs with ${on.join(", ")}; reset it with \`docker rm -f -v ${CONTAINER_NAME}\` and run again`,
    );
  }
}

/** Resolves the server, sweeps leftovers and builds the template: one call for each run. */
export async function setupSharedPostgres(
  opts: {
    env?: NodeJS.ProcessEnv;
    envFileText?: string | null;
    docker?: DockerRunner;
    migrate?: TemplateMigrator;
    template?: string;
    expectedVersions?: string[];
    readyTimeoutMs?: number;
  } = {},
): Promise<SharedTestPostgres> {
  const external = externalServerUrl(
    opts.env ?? process.env,
    opts.envFileText === undefined ? readEnvTestLocal() : opts.envFileText,
  );
  const startedAt = Date.now() / 1000;
  let adminUrl: string;
  let containerId: string | null = null;
  let containerWasRunning: boolean | null = null;
  let containerStartedAt: string | null = null;
  if (external) {
    adminUrl = external;
    describeServer(adminUrl);
  } else {
    const started = ensureContainer(opts.docker ?? realDocker);
    adminUrl = started.adminUrl;
    containerId = started.containerId;
    containerWasRunning = started.wasRunning;
    containerStartedAt = (opts.docker ?? realDocker)([
      "inspect",
      "-f",
      "{{.State.StartedAt}}",
      CONTAINER_NAME,
    ]);
  }
  await waitForServer(adminUrl, opts.readyTimeoutMs);
  if (containerId) await assertTestSettings(adminUrl);
  await sweepStaleDatabases(adminUrl);
  const template = opts.template ?? templateNameFor();
  await ensureTemplate(adminUrl, template, opts.migrate ?? cliMigrator, opts.expectedVersions);
  return {
    adminUrl,
    containerId,
    containerStartedAt,
    containerWasRunning,
    startedAt,
    startErrorLog: null,
    startLog: null,
    template,
  };
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // The recorder runs before the setup touches Docker, so it sees the setup's own start live.
  const external = externalServerUrl(process.env, readEnvTestLocal());
  if (!external) removeBarrierVolumes(boundedDocker(10_000), true);
  const recorder = external ? null : recordContainerStarts();
  let shared: SharedTestPostgres;
  try {
    if (recorder) await syncStartRecorder(recorder);
    shared = await setupSharedPostgres();
  } catch (err) {
    recorder?.stop();
    throw err;
  }
  shared = {
    ...shared,
    startLog: recorder?.log ?? null,
    startErrorLog: recorder?.errorLog ?? null,
  };
  project.provide("brainfsTestPg", shared);
  // R11 over the whole run: a file after the AC18 test may still start a container.
  return async () => {
    // Every start Docker recorded before this point is then in the log.
    if (recorder) await syncStartRecorder(recorder);
    const violation = containerStartViolation(shared);
    recorder?.stop();
    if (violation) throw new Error(`BFS-36 R11: ${violation}`);
    const left = pendingBarrierVolumes();
    if (left.length > 0) {
      throw new Error(
        `Docker did not remove the barrier volumes ${left.join(", ")}; remove them with \`docker volume rm ${left.join(" ")}\` (the next run also sweeps them)`,
      );
    }
  };
}
