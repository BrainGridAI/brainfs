import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrainFs, type BrainFsDbAdapter } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newTestDatabaseName } from "./helpers/global-setup-postgres.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-15 R11: the blob pins migration applies once on every migrate path. Each row builds a
// 0.1.0 database in its own Postgres database and migrates it. Kept apart from
// blob-pins.test.ts so the migrate paths run alone, well inside 90 seconds.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const MIGRATIONS = resolve(REPO_ROOT, "migrations");

type StoreKind = "databaseUrl" | "dbAdapter";

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

let databaseUrl = "";
let testDb: TestDatabase | null = null;
let pool: pg.Pool;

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
    testDb = await startTestPostgresContainer({ empty: true });
    databaseUrl = testDb.url;
    pool = new pg.Pool({ connectionString: databaseUrl, max: 8 });
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(testDb);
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
        // The sweep of the shared server finds a row database that a crashed run leaves.
        const dbName = newTestDatabaseName();
        await q(`CREATE DATABASE ${dbName} TEMPLATE template0`);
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
          // BFS-9: the commit delegates every ref_count recount to this helper.
          const def = await db.query(
            "SELECT pg_get_functiondef('_brainfs_definer_recompute_blob_ref_counts'::regproc) AS def",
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
