import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrainFs, type BrainFsDbAdapter } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// BFS-15 R11: the blob pins migration applies once on every migrate path. Each row builds a
// 0.1.0 database in its own Postgres database and migrates it. Kept apart from
// blob-pins.test.ts so the migrate paths run alone, well inside 90 seconds.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const MIGRATIONS = resolve(REPO_ROOT, "migrations");
const DOCKER_ENV = {
  ...process.env,
  PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

type StoreKind = "databaseUrl" | "dbAdapter";

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function uid(): string {
  return randomUUID().slice(0, 8);
}

let databaseUrl = "";
let managedContainerId: string | null = null;
let pool: pg.Pool;

function startTestPostgresContainer(): { containerId: string; url: string } {
  const cid = execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      `brainfs-pins-${uid()}`,
      "-e",
      "POSTGRES_USER=postgres",
      "-e",
      "POSTGRES_PASSWORD=postgres",
      "-e",
      "POSTGRES_DB=brainfs_test",
      "-p",
      "127.0.0.1::5432",
      "pgvector/pgvector:pg17",
      "-c",
      "max_connections=300",
    ],
    { encoding: "utf8", env: DOCKER_ENV },
  ).trim();
  const portLine = execFileSync("docker", ["port", cid, "5432/tcp"], {
    encoding: "utf8",
    env: DOCKER_ENV,
  }).trim();
  const hostPort = portLine.split(":").pop()?.trim();
  if (!hostPort) {
    throw new Error(`failed to resolve mapped port for container ${cid}: ${portLine}`);
  }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      execFileSync(
        "docker",
        ["exec", cid, "psql", "-U", "postgres", "-d", "brainfs_test", "-tAc", "SELECT 1"],
        { stdio: "ignore", env: DOCKER_ENV },
      );
      return {
        containerId: cid,
        url: `postgresql://postgres:postgres@127.0.0.1:${hostPort}/brainfs_test`,
      };
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  throw new Error(`Postgres test container ${cid} did not become ready within 30s`);
}

/** The async test adapter: one pool query per call, concurrent, DDL passed through. */
function poolAdapter(p: pg.Pool, onSql?: (sql: string) => void): BrainFsDbAdapter {
  return {
    query: async (sql: string, params?: unknown[]) => {
      onSql?.(sql);
      const res = params && params.length > 0 ? await p.query(sql, params) : await p.query(sql);
      // A multi-statement DDL string returns one result per statement.
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query(sql, params)).rows as T[];
}

describe("BFS-15 blob pins migration on the Postgres stores", () => {
  beforeAll(async () => {
    if (process.env.TEST_DATABASE_URL) {
      databaseUrl = process.env.TEST_DATABASE_URL;
    } else {
      const started = startTestPostgresContainer();
      managedContainerId = started.containerId;
      databaseUrl = started.url;
    }
    pool = new pg.Pool({ connectionString: databaseUrl, max: 8 });
  });

  afterAll(async () => {
    await pool?.end();
    if (managedContainerId) {
      try {
        execFileSync("docker", ["rm", "-f", "-v", managedContainerId], {
          stdio: "ignore",
          env: DOCKER_ENV,
        });
      } catch {
        // container already removed
      }
    }
  });

  describe("R11 The schema change applies once on every migrate path", () => {
    const pinsFile = readdirSync(MIGRATIONS).find((f) =>
      /^\d{14}_blob_pins\.sql$/.test(f),
    ) as string;
    const pinsVersion = pinsFile.replace(/\.sql$/, "");
    const coreSql = readFileSync(resolve(MIGRATIONS, "20261206060000_brainfs_core.sql"), "utf8");
    const perfSql = readFileSync(resolve(MIGRATIONS, "20261206221023_perf_bulk_ops.sql"), "utf8");
    const ac16: Array<[number, StoreKind, number]> = [
      [1, "databaseUrl", 1],
      [2, "databaseUrl", 2],
      [3, "dbAdapter", 2],
    ];
    for (const [row, kind, times] of ac16) {
      it(`BFS-15 AC16.${row}: ${kind} migrate ${times} time(s) upgrades a 0.1.0 database once`, async () => {
        const dbName = `bfs15_ac16_${row}_${uid()}`;
        await q(`CREATE DATABASE ${dbName}`);
        const url = databaseUrl.replace(/\/[^/?]+(\?|$)/, `/${dbName}$1`);
        const db = new pg.Pool({ connectionString: url, max: 8 });
        // db.end() resolves before each idle socket closes, so the DROP ... WITH (FORCE) below
        // can end a closing backend (57P01). The pool re-emits that as "error"; with no
        // listener it is an uncaught exception that fails the whole run.
        db.on("error", (err: Error & { code?: string }) => {
          if (err.code !== "57P01") throw err;
        });
        try {
          await db.query(coreSql);
          await db.query(perfSql);
          if (kind === "databaseUrl") {
            await db.query(
              `CREATE TABLE fs_schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
               INSERT INTO fs_schema_migrations (version) VALUES ('20261206060000_brainfs_core'), ('20261206221023_perf_bulk_ops');`,
            );
          }
          const blobs = [randomBytes(64), randomBytes(64), randomBytes(64)];
          const refs = [2, 1, 1];
          for (const [i, bytes] of blobs.entries()) {
            await db.query(
              "INSERT INTO fs_blobs (sha256, byte_size, content, ref_count) VALUES ($1, $2, $3, $4)",
              [sha256Hex(bytes), bytes.length, bytes, refs[i]],
            );
          }
          let perfRuns = 0;
          for (let i = 0; i < times; i += 1) {
            if (kind === "databaseUrl") {
              await BrainFs.open({ workspaceId: "kernos", databaseUrl: url, migrate: true });
            } else {
              await BrainFs.open({
                workspaceId: "kernos",
                migrate: true,
                dbAdapter: poolAdapter(db, (sql) => {
                  if (sql === perfSql) perfRuns += 1;
                }),
              });
            }
          }
          const idx = await db.query(
            "SELECT indexdef FROM pg_indexes WHERE tablename = 'fs_blob_pins' AND indexdef LIKE '%(sha256)%'",
          );
          expect(idx.rows.length).toBeGreaterThanOrEqual(1);
          const def = await db.query(
            "SELECT pg_get_functiondef('app_commit_fs_turn_impl'::regproc) AS def",
          );
          expect(String(def.rows[0]?.def)).toContain("fs_blob_pins");
          const versions = (
            await db.query("SELECT version FROM fs_schema_migrations ORDER BY version")
          ).rows.map((r) => r.version as string);
          expect(versions).toEqual(
            expect.arrayContaining([
              "20261206060000_brainfs_core",
              "20261206221023_perf_bulk_ops",
              pinsVersion,
            ]),
          );
          for (const [i, bytes] of blobs.entries()) {
            const rc = await db.query("SELECT ref_count FROM fs_blobs WHERE sha256 = $1", [
              sha256Hex(bytes),
            ]);
            expect(Number(rc.rows[0]?.ref_count)).toBe(refs[i]);
          }
          expect(perfRuns).toBeLessThanOrEqual(kind === "dbAdapter" ? 1 : 0);
        } finally {
          await db.end();
          await q(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        }
      });
    }
  });
});
