import { BrainFs, type BrainFsDbAdapter } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ident } from "./helpers/global-setup-postgres.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-9: with row-level security off (the default), the store runs inline workspace-scoped SQL
// and no `app_*` RPC on its read paths; with RLS on it runs the RPCs (postgres-rls.test.ts).
// The shared template is migrated without --with-rls, so this database has RLS off.

/** RPCs the RLS-off store must not call: each has an inline twin. */
const INLINE_PATH_RPCS = [
  "app_ensure_workspace",
  "app_get_workspace",
  "app_stage_inline_blob",
  "app_stage_inline_blobs_batch",
  "app_inspect_blob",
  "app_read_blob_slice",
  "app_read_files_batch",
  "app_get_files_batch",
  "app_get_file_hashes_batch",
  "app_stat_path_or_dir",
  "app_list_dir_entries",
  "app_list_files",
  "app_list_paths_for_blob",
  "app_max_checkpoint_seq",
  "app_list_commits",
  "app_file_history_page",
  "app_commit_changes",
  "app_commits_since",
  "app_list_active_claims",
  "app_release_claim",
  "app_search_fts",
  "app_search_vec",
  "app_search_hybrid",
  "app_read_pinned_blob",
];

/** The predicate every inline statement carries; see migrations/20261207145518_workspace_rpcs.sql. */
const GATE = "_brainfs_inline_mode()";

/** The turn commit stays an RPC on both paths: it is the positive control of the count. */
const COMMIT_RPCS = ["app_commit_fs_turn", "app_stage_and_commit_fs_turn"];

function angleEmbedding(theta: number): number[] {
  const v = new Array<number>(1536).fill(0);
  v[0] = Math.cos(theta);
  v[1] = Math.sin(theta);
  return v;
}

let testDb: TestDatabase | null = null;
let admin: pg.Pool;

/** Runs every read path of the SDK on a handle that already holds kernos files. */
async function driveReadPaths(fs: BrainFs, workspaceId: string): Promise<void> {
  expect((await fs.readFile("docs/a.txt")).toString("utf8")).toBe("kernos alpha invoice\n");
  const both = await fs.readFiles(["docs/a.txt", "docs/b.txt"]);
  expect(both.map((b) => b.toString("utf8"))).toEqual(["kernos alpha invoice\n", "kernos beta\n"]);
  const entry = await fs.statFile("docs/a.txt");
  expect(entry?.path).toBe("docs/a.txt");
  expect(await fs.statFile("docs/missing.txt")).toBeNull();
  expect((await fs.listFiles()).map((f) => f.path)).toEqual([
    "docs/a.txt",
    "docs/b.txt",
    "top.txt",
  ]);
  expect((await fs.listFiles("docs")).map((f) => f.path)).toEqual(["docs/a.txt", "docs/b.txt"]);
  expect((await fs.inspectBlob(entry?.sha256 ?? ""))?.sha256).toBe(entry?.sha256);
  expect((await fs.fileHistory("docs/a.txt", 10)).length).toBeGreaterThan(0);
  expect((await fs.stat()).workspaceId).toBe(workspaceId);
  const turn = fs.beginTurn({ sessionId: "s-read", turnId: "t-read" });
  const ls = await turn.exec("ls docs && cat docs/b.txt");
  expect(ls.stdout).toContain("a.txt");
  expect(ls.stdout).toContain("kernos beta");
  const claims = await fs.claimPaths("s-read", ["docs/a.txt"], 60);
  expect(await fs.releaseClaim(claims[0]?.claimId ?? "", "s-read")).toBe(true);
}

async function seed(fs: BrainFs): Promise<void> {
  await fs.writeFile("docs/a.txt", "kernos alpha invoice\n");
  await fs.writeFile("docs/b.txt", "kernos beta\n");
  await fs.writeFile("top.txt", "top\n");
}

/** Function call counts of this database, after every client backend has exited. */
async function functionCalls(dbName: string): Promise<Map<string, number>> {
  // A backend flushes its pending function statistics when it exits: terminate the store's
  // connections so the counts are complete, with no wait on the statistics interval.
  await admin.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
    [dbName],
  );
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const live = await admin.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [dbName],
    );
    if (live.rows[0]?.n === 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const client = await admin.connect();
  try {
    await client.query("SELECT pg_stat_clear_snapshot()");
    const res = await client.query<{ funcname: string; calls: string }>(
      "SELECT funcname, calls FROM pg_stat_user_functions",
    );
    return new Map(res.rows.map((r) => [r.funcname, Number(r.calls)]));
  } finally {
    client.release();
  }
}

describe("BFS-9 RLS off: the store runs inline SQL, not the app_* RPCs", () => {
  beforeAll(async () => {
    testDb = await startTestPostgresContainer();
    admin = new pg.Pool({ connectionString: testDb.url, max: 2 });
    // Count plpgsql function calls of every new connection of this database.
    await admin.query(`ALTER DATABASE ${ident(testDb.dbName)} SET track_functions = 'pl'`);
  });

  afterAll(async () => {
    await admin?.end();
    await dropTestDatabase(testDb);
  });

  it("BFS-9 RLS-off: a databaseUrl store calls no app_* RPC on its read paths and keeps workspaces apart", async () => {
    const db = testDb as TestDatabase;
    const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: db.url, withSearch: true });
    await seed(fs);
    await fs.indexFile("docs/a.txt", { embedding: angleEmbedding(0.3) });
    await driveReadPaths(fs, "kernos");
    expect((await fs.search("invoice", { limit: 5 })).map((h) => h.path)).toEqual(["docs/a.txt"]);
    expect(
      (await fs.search("", { embedding: angleEmbedding(0.3), limit: 5 })).map((h) => h.path),
    ).toContain("docs/a.txt");
    const sha = (await fs.statFile("docs/a.txt"))?.sha256 ?? "";

    // The inline path keeps the workspace filter: a rival workspace sees nothing of kernos.
    const rival = await BrainFs.open({
      workspaceId: "rival",
      databaseUrl: db.url,
      withSearch: true,
    });
    await expect(rival.readFile("docs/a.txt")).rejects.toThrow();
    expect(await rival.listFiles()).toEqual([]);
    expect(await rival.statFile("docs/a.txt")).toBeNull();
    expect(await rival.inspectBlob(sha)).toBeNull();
    expect(await rival.search("invoice", { limit: 5 })).toEqual([]);

    const calls = await functionCalls(db.dbName);
    const commits = COMMIT_RPCS.reduce((n, f) => n + (calls.get(f) ?? 0), 0);
    expect(commits, "the turn commit RPC is counted (positive control)").toBeGreaterThanOrEqual(3);
    const called = INLINE_PATH_RPCS.filter((f) => (calls.get(f) ?? 0) > 0);
    expect(called).toEqual([]);
  });

  it("BFS-9 RLS-off: a dbAdapter store sends no app_* RPC on its read paths", async () => {
    const db = testDb as TestDatabase;
    const pool = new pg.Pool({ connectionString: db.url, max: 4 });
    const sent: string[] = [];
    const adapter: BrainFsDbAdapter = {
      query: async (sql: string, params?: unknown[]) => {
        sent.push(sql);
        const res =
          params && params.length > 0 ? await pool.query(sql, params) : await pool.query(sql);
        const last = Array.isArray(res) ? res[res.length - 1] : res;
        return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
      },
    };
    try {
      const fs = await BrainFs.open({ workspaceId: "kernos-adapter", dbAdapter: adapter });
      await seed(fs);
      const beforeReads = sent.length;
      await driveReadPaths(fs, "kernos-adapter");
      const readSql = sent.slice(beforeReads);
      expect(readSql.length).toBeGreaterThan(5);
      const rpcCalls = readSql.filter((sql) =>
        INLINE_PATH_RPCS.some((f) => new RegExp(`\\b${f}\\s*\\(`).test(sql)),
      );
      expect(rpcCalls).toEqual([]);
      // The write path still commits through the turn RPC.
      expect(sent.some((sql) => sql.includes("app_commit_fs_turn("))).toBe(true);
    } finally {
      await pool.end();
    }
  });

  it("BFS-9 RLS-off: the inline gate is planned away, and replacing it invalidates a cached inline plan", async () => {
    const db = testDb as TestDatabase;
    const pool = new pg.Pool({ connectionString: db.url, max: 2 });
    const sent: { sql: string; params: unknown[] }[] = [];
    const adapter: BrainFsDbAdapter = {
      query: async (sql: string, params?: unknown[]) => {
        sent.push({ sql, params: params ?? [] });
        const res =
          params && params.length > 0 ? await pool.query(sql, params) : await pool.query(sql);
        const last = Array.isArray(res) ? res[res.length - 1] : res;
        return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
      },
    };
    const client = new pg.Client({ connectionString: db.url });
    await client.connect();
    try {
      const fs = await BrainFs.open({ workspaceId: "kernos-gate", dbAdapter: adapter });
      await seed(fs);
      await driveReadPaths(fs, "kernos-gate");
      const gated = sent.filter((s) => s.sql.includes(GATE));
      expect(gated.some((s) => /^\s*SELECT\b/i.test(s.sql))).toBe(true);
      expect(gated.some((s) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(s.sql))).toBe(true);

      // RLS off: the planner inlines the gate to true, in a custom and in a generic plan, so no
      // inline statement calls it.
      const plan = async (text: string, values?: unknown[]): Promise<string> => {
        const res = await client.query(text, values);
        return res.rows.map((r) => String(r["QUERY PLAN"])).join("\n");
      };
      for (const s of gated) {
        expect(await plan(`EXPLAIN (VERBOSE) ${s.sql}`, s.params)).not.toContain(
          "_brainfs_inline_mode",
        );
        expect(await plan(`EXPLAIN (VERBOSE, GENERIC_PLAN) ${s.sql}`)).not.toContain(
          "_brainfs_inline_mode",
        );
      }

      // A cached generic plan of an inline read is invalidated when the gate is replaced: the
      // next execution fails closed with the gate's error. The replacement is rolled back.
      const read = gated.find((s) =>
        /FROM fs_files WHERE _brainfs_inline_mode\(\) AND workspace_id = \$1 AND path = \$2/.test(
          s.sql,
        ),
      );
      expect(read, "the dbAdapter get_file statement").toBeDefined();
      const probe = { name: "bfs9_gate_probe", text: read?.sql ?? "", values: read?.params ?? [] };
      await client.query("SET plan_cache_mode = force_generic_plan");
      expect((await client.query(probe)).rows).toHaveLength(1);
      expect((await client.query(probe)).rows).toHaveLength(1);
      await client.query("BEGIN");
      await client.query(`CREATE OR REPLACE FUNCTION _brainfs_inline_mode() RETURNS boolean
        LANGUAGE plpgsql STABLE AS $gate$
        BEGIN
          RAISE EXCEPTION 'brainfs_inline_sql_off: probe' USING ERRCODE = '55000';
        END
        $gate$`);
      expect(await plan(`EXPLAIN (VERBOSE, GENERIC_PLAN) ${read?.sql ?? ""}`)).toContain(
        "_brainfs_inline_mode()",
      );
      const err = (await client.query(probe).then(
        () => null,
        (e: unknown) => e,
      )) as (Error & { code?: string }) | null;
      expect(err?.code).toBe("55000");
      expect(err?.message.startsWith("brainfs_inline_sql_off:")).toBe(true);
      await client.query("ROLLBACK");
      expect((await client.query(probe)).rows).toHaveLength(1);
    } finally {
      await client.end();
      await pool.end();
    }
  });
});
