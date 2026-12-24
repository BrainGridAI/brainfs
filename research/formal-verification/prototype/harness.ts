import { BrainFs, type BrainFsDbAdapter } from "@braingrid/brainfs";
import pg from "pg";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "../../../tests/integration/helpers/postgres-container.js";
import { mutantSql, type SqlMutant } from "./sql-mutants.js";

/** One test database (a clone of the migrated template) and one pool on it. */
export interface Bench {
  db: TestDatabase;
  pool: pg.Pool;
  close(): Promise<void>;
}

/** A fresh database with the real migrations; with `mutant`, the commit function has that bug. */
export async function openBench(mutant?: SqlMutant): Promise<Bench> {
  const db = await startTestPostgresContainer();
  const pool = new pg.Pool({ connectionString: db.url, max: 8 });
  pool.on("error", () => {});
  if (mutant) await pool.query(mutantSql(mutant));
  return {
    db,
    pool,
    close: async () => {
      await pool.end().catch(() => undefined);
      await dropTestDatabase(db);
    },
  };
}

/** The `dbAdapter` store over one shared pool: a handle opens no connection of its own. */
export function poolAdapter(pool: pg.Pool): BrainFsDbAdapter {
  return {
    query: async (sql: string, params?: unknown[]) => {
      const res =
        params && params.length > 0 ? await pool.query(sql, params) : await pool.query(sql);
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

export type StoreKind = "dbAdapter" | "databaseUrl" | "memory";

export function openWorkspace(
  bench: Bench | null,
  kind: StoreKind,
  workspaceId: string,
  maxBytes?: number,
): Promise<BrainFs> {
  const base = { workspaceId, ...(maxBytes === undefined ? {} : { maxBytes }) };
  // No database option: the SDK's in-memory store, which its users take in their unit tests.
  if (kind === "memory" || !bench) return BrainFs.open(base);
  return kind === "databaseUrl"
    ? BrainFs.open({ ...base, databaseUrl: bench.db.url })
    : BrainFs.open({ ...base, dbAdapter: poolAdapter(bench.pool) });
}
