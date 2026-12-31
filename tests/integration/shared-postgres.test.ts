import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainFs } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  assertTestSettings,
  boundedDocker,
  CONTAINER_NAME,
  cliMigrator,
  containerStartViolation,
  DOCKER_ENV,
  describeServer,
  ensureContainer,
  ensureTemplate,
  ident,
  migrationVersions,
  newTestDatabaseName,
  pendingBarrierVolumes,
  removeBarrierVolumes,
  setupSharedPostgres,
  sweepStaleDatabases,
  syncStartRecorder,
  type TemplateMigrator,
  templateComment,
  withDatabase,
} from "./helpers/global-setup-postgres.js";
import {
  dropTestDatabase,
  hostPsql,
  splitPassword,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-36: one Postgres server for the whole integration run. In CI the server is a service
// named by BRAINFS_TEST_PG_URL, so the scenarios that need the container the setup owns skip.
// Each scenario that builds a template uses its own name and drops it, so none changes the
// template of the run.

const shared = inject("brainfsTestPg");
const ownsContainer = shared.containerId !== null;
const EXPECTED = migrationVersions();

async function query<T extends pg.QueryResultRow = Record<string, unknown>>(
  url: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

const admin = (sql: string, params: unknown[] = []) => query(shared.adminUrl, sql, params);

async function databaseExists(name: string): Promise<boolean> {
  return (await admin("SELECT 1 FROM pg_database WHERE datname = $1", [name])).length === 1;
}

async function dropTemplate(name: string): Promise<void> {
  if (!(await databaseExists(name))) return;
  await admin(`ALTER DATABASE ${ident(name)} WITH IS_TEMPLATE false`);
  await admin(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
}

function scratchTemplateName(): string {
  return `brainfs_tpl_test_${randomBytes(4).toString("hex")}`;
}

async function versionsOf(url: string): Promise<string[]> {
  return (
    await query<{ version: string }>(url, "SELECT version FROM fs_schema_migrations ORDER BY 1")
  ).map((r) => r.version);
}

const created: TestDatabase[] = [];
const templates: string[] = [];

async function fileDatabase(opts: { empty?: boolean } = {}): Promise<TestDatabase> {
  const db = await startTestPostgresContainer(opts);
  created.push(db);
  return db;
}

afterAll(async () => {
  for (const db of created) await dropTestDatabase(db);
  for (const name of templates) await dropTemplate(name);
});

describe("BFS-36 R1: one server for each run", () => {
  it.skipIf(!ownsContainer)("BFS-36 AC2: a second setup reuses the running server", () => {
    const startedAt = () =>
      execFileSync("docker", ["inspect", "-f", "{{.State.StartedAt}}", CONTAINER_NAME], {
        encoding: "utf8",
        env: DOCKER_ENV,
      }).trim();
    const before = startedAt();
    const again = ensureContainer();
    expect(again.containerId).toBe(shared.containerId);
    expect(again.adminUrl).toBe(shared.adminUrl);
    expect(startedAt()).toBe(before);
  });
});

describe("BFS-36 R2: migrate once into a template", () => {
  it("BFS-36 AC4: a file database holds every migration", async () => {
    const db = await fileDatabase();
    expect(db.dbName).toMatch(/^brainfs_t_\d{10}_[0-9a-f]{8}$/);
    expect(await versionsOf(db.url)).toEqual([
      "20261206060000_brainfs_core",
      "20261206060001_brainfs_search",
      "20261206221023_perf_bulk_ops",
      "20261207101551_blob_pins",
      "20261207145518_workspace_rpcs",
      "20261224160822_path_tombstones",
      "20261224165141_twin_glob_and_symlink",
    ]);
  });

  it("BFS-36 AC5: a CLI older than the migration files fails the setup", async () => {
    const name = scratchTemplateName();
    templates.push(name);
    const olderCli: TemplateMigrator = async (url) => {
      await cliMigrator(url);
      await query(url, "DELETE FROM fs_schema_migrations WHERE version = $1", [
        "20261207101551_blob_pins",
      ]);
    };
    await expect(ensureTemplate(shared.adminUrl, name, olderCli, EXPECTED)).rejects.toThrow(
      /20261207101551_blob_pins.*rebuild/,
    );
    const [row] = await admin("SELECT datistemplate FROM pg_database WHERE datname = $1", [name]);
    expect(row?.datistemplate).toBe(false);
  });
});

describe("BFS-36 R3: each file gets its own database", () => {
  it("BFS-36 AC6: two files never see each other's rows", async () => {
    const a = await fileDatabase();
    const b = await fileDatabase();
    expect(a.url).not.toBe(b.url);
    expect(a.dbName).not.toBe(b.dbName);
    const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: a.url });
    const turn = fs.beginTurn({ sessionId: "s1", turnId: "t1" });
    await turn.writeFile("notes.md", "kernos notes\n");
    await turn.commit("write notes");
    expect(
      await query(a.url, "SELECT 1 FROM fs_files WHERE workspace_id = 'kernos' AND path = $1", [
        "notes.md",
      ]),
    ).toHaveLength(1);
    expect(await query(b.url, "SELECT 1 FROM fs_workspaces WHERE workspace_id = 'kernos'")).toEqual(
      [],
    );
  });

  it("BFS-36 AC7.1: the database goes away with its file, with an open handle on it", async () => {
    const db = await startTestPostgresContainer();
    const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: db.url });
    await fs.statFile("notes.md"); // the handle now holds a pooled connection
    await dropTestDatabase(db);
    expect(await databaseExists(db.dbName)).toBe(false);
  });

  it("BFS-36 AC7.2: the database goes away with its file, after another drop removed it", async () => {
    const db = await startTestPostgresContainer();
    await dropTestDatabase(db);
    await expect(dropTestDatabase(db)).resolves.toBeUndefined();
    expect(await databaseExists(db.dbName)).toBe(false);
  });
});

describe("BFS-36 R4: an empty database where a test needs one", () => {
  const cases: Array<[string, boolean, boolean]> = [
    ["1", false, true],
    ["2", true, false],
  ];
  for (const [row, empty, present] of cases) {
    it(`BFS-36 AC8.${row}: empty ${empty} gives fs_blobs ${present ? "present" : "absent"}`, async () => {
      const template1 = withDatabase(shared.adminUrl, "template1");
      // Runs that share the server take turns on template1: one session holds the lock in the
      // postgres database while it probes, creates the database and removes its probe table.
      const lock = new pg.Client({ connectionString: withDatabase(shared.adminUrl, "postgres") });
      await lock.connect();
      let db: TestDatabase;
      try {
        await lock.query("SELECT pg_advisory_lock(hashtext('brainfs-test-ac8-template1'))");
        // Only a table this test creates is removed again: a server may hold its own.
        const [had] = await query<{ t: string | null }>(
          template1,
          "SELECT to_regclass('public.fs_blobs')::text AS t",
        );
        if (!had?.t) await query(template1, "CREATE TABLE fs_blobs (probe int)");
        try {
          db = await fileDatabase({ empty });
        } finally {
          if (!had?.t) await query(template1, "DROP TABLE IF EXISTS fs_blobs");
        }
      } finally {
        await lock.end();
      }
      const tables = (
        await query<{ table_name: string }>(
          db.url,
          "SELECT table_name FROM information_schema.tables WHERE table_name IN ('fs_blobs', 'fs_schema_migrations')",
        )
      ).map((r) => r.table_name);
      expect(tables.includes("fs_blobs")).toBe(present);
      expect(tables.includes("fs_schema_migrations")).toBe(present);
    });
  }
});

describe("BFS-36 R5: test-only server settings", () => {
  for (const [row, name] of [
    ["1", "fsync"],
    ["2", "synchronous_commit"],
    ["3", "full_page_writes"],
  ] as const) {
    it.skipIf(!ownsContainer)(`BFS-36 AC9.${row}: ${name} is off`, async () => {
      const db = await fileDatabase();
      const [row0] = await query<Record<string, string>>(db.url, `SHOW ${name}`);
      expect(row0?.[name]).toBe("off");
    });
  }

  it("BFS-36 AC19: a reused server with a setting on fails the setup", async () => {
    const url = new URL(shared.adminUrl);
    url.searchParams.set("options", "-c synchronous_commit=on");
    await expect(assertTestSettings(url.toString())).rejects.toThrow(
      /synchronous_commit=on.*docker rm -f -v brainfs-test-pg/,
    );
  });
});

describe("BFS-36 R6: a server named by the environment", () => {
  it("BFS-36 AC10: the setup uses a server it did not start", async () => {
    const name = scratchTemplateName();
    templates.push(name);
    const calls: string[][] = [];
    const result = await setupSharedPostgres({
      env: { BRAINFS_TEST_PG_URL: shared.adminUrl },
      envFileText: null,
      docker: (args) => {
        calls.push(args);
        return "";
      },
      template: name,
    });
    expect(result).toEqual({
      adminUrl: shared.adminUrl,
      containerId: null,
      containerStartedAt: null,
      containerWasRunning: null,
      startedAt: expect.any(Number),
      startErrorLog: null,
      startLog: null,
      template: name,
    });
    const db = await startTestPostgresContainer({ shared: result });
    created.push(db);
    expect(await versionsOf(db.url)).toEqual(EXPECTED);
    expect(calls).toEqual([]);
  });

  const unreachable: Array<[string, string, string]> = [
    ["1", "postgres://postgres:s3cret@127.0.0.1:1/postgres", "127.0.0.1:1"],
    ["2", "postgres://postgres:s3cret@[bad/postgres", "BRAINFS_TEST_PG_URL"],
  ];
  for (const [row, url, shown] of unreachable) {
    it(`BFS-36 AC11.${row}: a server that does not answer fails with a safe message`, async () => {
      const err = await setupSharedPostgres({
        env: { BRAINFS_TEST_PG_URL: url },
        envFileText: null,
        docker: () => {
          throw new Error("docker must not run");
        },
        readyTimeoutMs: 1_500,
      }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(shown);
      expect((err as Error).message).not.toContain("s3cret");
    });
  }
});

describe("BFS-36 R6: a failed psql on an external server", () => {
  const hasPsql = spawnSync("psql", ["--version"], { env: DOCKER_ENV }).status === 0;
  it.skipIf(!hasPsql)("BFS-36 AC11: a failed host psql holds no password", async () => {
    // psql rejects an option that carries the password before it connects, so the case needs no
    // login and holds on any server: the password is in the URL and in psql's own error output.
    const password = `s3cret-psql-${randomBytes(4).toString("hex")}`;
    const url = new URL(shared.adminUrl);
    url.password = password;
    const err = (() => {
      try {
        hostPsql(url.toString(), "SELECT 1", [`--${password}`]);
        return null;
      } catch (e) {
        return e as Error & { stderr?: string };
      }
    })();
    expect(err).toBeInstanceOf(Error);
    expect(err?.stderr).toMatch(/option/);
    // Every field a reporter may print, not only the message.
    const fields = JSON.stringify({ ...err, message: err?.message, stack: err?.stack });
    expect(fields).not.toContain(password);
  });

  it("BFS-36 AC11: psql gets no password in argv and keeps the other options as written", () => {
    expect(
      splitPassword("postgres://u:p%40ss@h:5432/d?options=-c%20statement_timeout%3D5000"),
    ).toEqual({
      target: "postgres://u@h:5432/d?options=-c%20statement_timeout%3D5000",
      password: "p@ss",
    });
    expect(splitPassword("postgres://u@h/d?sslmode=disable&password=q%2Bw")).toEqual({
      target: "postgres://u@h/d?sslmode=disable",
      password: "q+w",
    });
    expect(splitPassword("postgres://u@h/d?%70assword=fake&sslmode=disable")).toEqual({
      target: "postgres://u@h/d?sslmode=disable",
      password: "fake",
    });
  });
});

describe("BFS-36 R6: a failed template migrate", () => {
  it("BFS-36 AC11: a failed template migrate names the server and holds no password", async () => {
    // A database name no run creates, so the migrate fails on connect and writes nothing.
    const absent = `brainfs_absent_${randomBytes(6).toString("hex")}`;
    const url = new URL(shared.adminUrl);
    url.username = "postgres";
    url.password = "s3cret-migrate";
    url.pathname = `/${absent}`;
    // No query option may name another database (dbname=) in place of the path.
    url.search = "";
    const err = await cliMigrator(url.toString()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("brainfs migrate of the test template failed on");
    expect((err as Error).message).toContain(describeServer(url.toString()).redacted);
    expect((err as Error).message).not.toContain("s3cret-migrate");
    const left = await query(shared.adminUrl, "SELECT 1 FROM pg_database WHERE datname = $1", [
      absent,
    ]);
    expect(left).toEqual([]);
  });
});

describe("BFS-36 R7: leftovers of a crashed run", () => {
  describe("BFS-36 R7: the sweep keeps all but old file databases of its own role", () => {
    const now = Date.now();
    const otherRole = `brainfs_probe_${randomBytes(3).toString("hex")}`;
    // Every name is this run's own, so a run in another worktree never shares a fixture.
    const cases: Array<[string, string, boolean]> = [
      ["1", newTestDatabaseName(now - 7 * 3600_000), false],
      ["2", newTestDatabaseName(now - 3600_000), true],
      ["3", `t_1700000000_${randomBytes(4).toString("hex")}`, true],
      ["4", `brainfs_t_1700000000_${randomBytes(4).toString("hex")}_extra`, true],
      ["5", newTestDatabaseName(now - 7 * 3600_000), true],
    ];
    let dropOtherRole: (() => Promise<void>) | null = null;
    const createdDatabases: string[] = [];
    // A setup failure fails each entry inside its test, with the setup's own error.
    let setupError: unknown = null;
    beforeAll(async () => {
      try {
        const { createOwnRole } = await import("./helpers/postgres-container.js");
        dropOtherRole = await createOwnRole(otherRole);
        for (const [row, name] of cases) {
          // Entry 5 is old, but another role owns it.
          const owner = row === "5" ? ` OWNER ${ident(otherRole)}` : "";
          await admin(`CREATE DATABASE ${ident(name)}${owner} TEMPLATE template0`);
          createdDatabases.push(name);
        }
        // Another run's setup may sweep the old database first: what counts is that it is gone.
        await sweepStaleDatabases(shared.adminUrl, now);
      } catch (error) {
        setupError = error;
      }
    });
    afterAll(async () => {
      // Only what this suite created: never a role or database of another run.
      for (const name of createdDatabases) {
        await admin(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
      }
      await dropOtherRole?.();
    });
    for (const [row, name, kept] of cases) {
      it(`BFS-36 AC13.${row}: ${name} is ${kept ? "kept" : "dropped"}`, async () => {
        if (setupError) throw setupError;
        expect(await databaseExists(name)).toBe(kept);
      });
    }

    it("BFS-36 AC13.5: a role another run holds is never dropped by this suite", async () => {
      const { createOwnRole } = await import("./helpers/postgres-container.js");
      const held = `brainfs_probe_${randomBytes(3).toString("hex")}`;
      const dropHeld = await createOwnRole(held);
      try {
        // A second create of the same name fails and gives no drop function.
        await expect(createOwnRole(held)).rejects.toThrow(/already exists/);
        const [row] = await query<{ n: number }>(
          shared.adminUrl,
          "SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1",
          [held],
        );
        expect(row?.n).toBe(1);
      } finally {
        await dropHeld();
      }
    });
  });

  const states: Array<[string, string, (name: string) => Promise<void>]> = [
    ["1", "is not marked as a template", async () => {}],
    [
      "2",
      "is marked as a template and allows connections",
      async (name) => {
        await admin(`ALTER DATABASE ${ident(name)} WITH IS_TEMPLATE true`);
      },
    ],
    [
      "3",
      "is marked, refuses connections and its comment lacks a version",
      async (name) => {
        await admin(`ALTER DATABASE ${ident(name)} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`);
        const partial = templateComment(EXPECTED.filter((v) => v !== "20261207101551_blob_pins"));
        await admin(`COMMENT ON DATABASE ${ident(name)} IS '${partial}'`);
      },
    ],
  ];
  for (const [row, state, arrange] of states) {
    it(`BFS-36 AC14.${row}: a template that ${state} is built again`, async () => {
      const name = scratchTemplateName();
      templates.push(name);
      await admin(`CREATE DATABASE ${ident(name)} TEMPLATE template0`);
      await arrange(name);
      expect(await ensureTemplate(shared.adminUrl, name, cliMigrator, EXPECTED)).toEqual({
        built: true,
      });
      const [flags] = await admin(
        "SELECT datistemplate, datallowconn FROM pg_database WHERE datname = $1",
        [name],
      );
      expect(flags).toEqual({ datistemplate: true, datallowconn: false });
      const db = await startTestPostgresContainer({ shared: { ...shared, template: name } });
      created.push(db);
      expect(await versionsOf(db.url)).toEqual(EXPECTED);
    });
  }
});

describe("BFS-36 R8: two runs at once", () => {
  it("BFS-36 AC15: two setups at once build one template", async () => {
    const name = scratchTemplateName();
    templates.push(name);
    const viaFile = await fileDatabase();
    let runs = 0;
    const counting: TemplateMigrator = async (url) => {
      runs += 1;
      await cliMigrator(url);
    };
    const results = await Promise.all([
      ensureTemplate(shared.adminUrl, name, counting, EXPECTED),
      ensureTemplate(viaFile.url, name, counting, EXPECTED),
    ]);
    expect(runs).toBe(1);
    expect(results.map((r) => r.built).sort()).toEqual([false, true]);
  });
});

describe("BFS-36 R11: one container start per run", () => {
  it.skipIf(!ownsContainer)(
    "BFS-36 AC18: a run starts at most one Postgres container, none when it already runs",
    async () => {
      // The setup's teardown applies the same rule once every file has run.
      if (!shared.containerWasRunning) {
        // The stream may write the setup's own start a moment after it happened.
        await expect
          .poll(() => readFileSync(shared.startLog as string, "utf8").includes(CONTAINER_NAME), {
            timeout: 5_000,
          })
          .toBe(true);
      }
      expect(containerStartViolation(shared)).toBeNull();
    },
  );

  it.skipIf(!ownsContainer)(
    "BFS-36 AC18: the barrier's Docker calls are bounded and a failed call fails the count",
    async () => {
      // `docker events` with no --until never ends: the bounded runner must time it out.
      const started = Date.now();
      let timedOut: unknown = null;
      try {
        boundedDocker(500)(["events"]);
      } catch (e) {
        timedOut = e;
      }
      expect((timedOut as { code?: string } | null)?.code).toBe("ETIMEDOUT");
      expect(Date.now() - started).toBeLessThan(5_000);
      const dir = mkdtempSync(join(tmpdir(), "brainfs-ac18-"));
      try {
        const recorder = { log: join(dir, "starts.log"), errorLog: join(dir, "starts.err") };
        writeFileSync(recorder.log, "");
        writeFileSync(recorder.errorLog, "");
        const stuck = () => {
          throw Object.assign(new Error("spawnSync docker ETIMEDOUT"), { code: "ETIMEDOUT" });
        };
        expect(await syncStartRecorder(recorder, 1_000, stuck)).toBe(false);
        expect(readFileSync(recorder.errorLog, "utf8")).toMatch(/ETIMEDOUT/);
        // A barrier the stream saw but Docker would not remove is kept and removed later.
        const removed: string[] = [];
        const seenButStuck = (args: string[]) => {
          const name = args[args.length - 1] as string;
          if (args[1] === "create")
            appendFileSync(recorder.log, `volume|${name}||<no value>|create\n`);
          if (args[1] === "rm") throw new Error("volume rm timed out");
          return "";
        };
        writeFileSync(recorder.errorLog, "");
        expect(await syncStartRecorder(recorder, 1_000, seenButStuck)).toBe(true);
        const kept = pendingBarrierVolumes();
        expect(kept.length).toBeGreaterThan(0);
        removeBarrierVolumes((args) => {
          removed.push(args[args.length - 1] as string);
          return "";
        });
        expect(removed).toEqual(expect.arrayContaining(kept));
        expect(pendingBarrierVolumes()).toEqual([]);
        // The sweep takes a labelled volume only when it also has a barrier's own name.
        const swept: string[] = [];
        removeBarrierVolumes((args) => {
          if (args[1] === "ls") return "pg-backup\nbrainfs-test-pg-barrier-0123456789ab\n";
          swept.push(args[args.length - 1] as string);
          return "";
        }, true);
        expect(swept).toEqual(["brainfs-test-pg-barrier-0123456789ab"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("BFS-36 AC18: a failed event stream fails the count instead of passing it", () => {
    const dir = mkdtempSync(join(tmpdir(), "brainfs-ac18-"));
    try {
      const startLog = join(dir, "starts.log");
      const startErrorLog = join(dir, "starts.err");
      writeFileSync(startLog, "");
      writeFileSync(startErrorLog, "exited: 1\n");
      const fake = {
        ...shared,
        containerId: "fake",
        containerWasRunning: true,
        containerStartedAt: "t0",
        startLog,
        startErrorLog,
      };
      expect(containerStartViolation(fake, () => "t0")).toMatch(/docker events stream failed/);
      writeFileSync(startErrorLog, "");
      expect(containerStartViolation(fake, () => "t0")).toBeNull();
      expect(containerStartViolation(fake, () => "t1")).toMatch(/started again/);
      writeFileSync(
        startLog,
        `container|a|${CONTAINER_NAME}|pgvector/pgvector:pg17|start\ncontainer|b|brainfs-cloud-bench-1a2b3c4d|pgvector/pgvector:pg17|start\ncontainer|c|brainfs-bfs17-fuse-1a2b3c4d|ubuntu:24.04|start\nvolume|brainfs-test-pg-barrier-1||<no value>|create\n`,
      );
      expect(containerStartViolation({ ...fake, containerWasRunning: false })).toBeNull();
      writeFileSync(
        startLog,
        `container|a|${CONTAINER_NAME}|pgvector/pgvector:pg17|start\ncontainer|d|brainfs-pins-1a2b3c4d|pgvector/pgvector:pg17|start\n`,
      );
      expect(containerStartViolation({ ...fake, containerWasRunning: false })).toMatch(
        /brainfs-pins-1a2b3c4d/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
