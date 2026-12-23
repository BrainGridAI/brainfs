import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrainFs, type BrainFsDbAdapter } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { ident } from "./helpers/global-setup-postgres.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-9: a store caches the RLS mode. Row-level security turned on by another process must
// not leave a store that cached "RLS off" running inline SQL, also with a superuser login
// (which bypasses RLS). Every inline statement carries `_brainfs_inline_mode()`: the RLS
// migration replaces it with a version that raises 55000, so a stale inline statement fails
// closed, and the store reads the mode again and retries on the app_* RPC path.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_BIN = join(REPO_ROOT, "target/debug/brainfs");
/** The RLS suite's lock: this file turns RLS on, which creates the cluster-wide roles. */
const SUITE_LOCK_KEY = "brainfs-bfs9-postgres-rls-suite";
/** The RLS suite's mark: a crashed run's roles are then dropped by that suite's reset. */
const SUITE_MARK = "brainfs-bfs9-rls-suite";
const BRAINFS_ROLES = ["brainfs_app", "brainfs_admin"] as const;
const GATE = "_brainfs_inline_mode()";
const GATE_MARKER = "brainfs_inline_sql_off:";

/** SQL the stores send that is neither an RPC call nor an inline statement. */
const MODE_CHECK =
  /to_regprocedure\('_brainfs_assert_rls_consistent\(\)'\)|SELECT _brainfs_assert_rls_consistent\(\)/;
const APP_CALL = /\bapp_\w+\s*\(/;
/** RPCs with an inline twin: the RLS-off store must not call them. */
const INLINE_TWIN_RPCS = [
  "app_ensure_workspace",
  "app_get_workspace",
  "app_stage_inline_blob",
  "app_stage_inline_blobs_batch",
  "app_stage_object_blob_prep",
  "app_authorize_workspace_blob",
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
];

interface Sent {
  sql: string;
  code?: string;
  message?: string;
}

let lockClient: pg.Client | null = null;
let testDb: TestDatabase | null = null;
let admin: pg.Pool;
let createdRoles = false;

function adminUrl(): string {
  const shared = inject("brainfsTestPg");
  if (!shared) throw new Error("no shared test Postgres: run this file in the integration project");
  return shared.adminUrl;
}

async function adminSql(text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const client = new pg.Client({ connectionString: adminUrl() });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}

function cliMigrateWithRls(url: string): { rlsEnabled: boolean } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAINFS_DATABASE_URL;
  delete env.BRAINFS_WORKSPACE;
  const res = spawnSync(
    CLI_BIN,
    ["--database-url", url, "migrate", "--with-search", "--with-rls"],
    { encoding: "utf8", env },
  );
  if (res.status !== 0) {
    throw new Error(`brainfs migrate --with-rls failed (${res.status}): ${res.stderr}`);
  }
  return JSON.parse((res.stdout ?? "").trim().split("\n").pop() ?? "{}");
}

/** Function call counts of the test database, after every client backend has exited. */
async function functionCalls(dbName: string): Promise<Map<string, number>> {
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

function delta(after: Map<string, number>, before: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [f, n] of after) {
    const d = n - (before.get(f) ?? 0);
    if (d > 0) out.set(f, d);
  }
  return out;
}

function appCalls(calls: Map<string, number>): string[] {
  return [...calls.keys()].filter((f) => f.startsWith("app_")).sort();
}

function recordingAdapter(url: string): { adapter: BrainFsDbAdapter; sent: Sent[]; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  // functionCalls terminates the backends: an idle client then reports an error.
  pool.on("error", () => {});
  const sent: Sent[] = [];
  const adapter: BrainFsDbAdapter = {
    query: async (sql: string, params?: unknown[]) => {
      const rec: Sent = { sql };
      sent.push(rec);
      try {
        const res =
          params && params.length > 0 ? await pool.query(sql, params) : await pool.query(sql);
        const last = Array.isArray(res) ? res[res.length - 1] : res;
        return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
      } catch (err) {
        const e = err as Error & { code?: string };
        rec.code = e.code;
        rec.message = e.message;
        throw err;
      }
    },
  };
  return { adapter, sent, pool };
}

async function seed(fs: BrainFs): Promise<void> {
  await fs.writeFile("docs/a.txt", "kernos alpha invoice\n");
  await fs.writeFile("docs/b.txt", "kernos beta\n");
}

/** Reads and writes that each run an inline statement while RLS is off. */
async function driveReadsAndWrites(fs: BrainFs, tag: string): Promise<void> {
  expect((await fs.readFile("docs/a.txt")).toString("utf8")).toBe("kernos alpha invoice\n");
  expect((await fs.listFiles("docs")).map((f) => f.path)).toEqual(
    expect.arrayContaining(["docs/a.txt", "docs/b.txt"]),
  );
  const entry = await fs.statFile("docs/b.txt");
  expect(entry?.path).toBe("docs/b.txt");
  expect((await fs.inspectBlob(entry?.sha256 ?? ""))?.sha256).toBe(entry?.sha256);
  expect((await fs.fileHistory("docs/a.txt", 5)).length).toBeGreaterThan(0);
  await fs.writeFile(`docs/${tag}.txt`, `written ${tag}\n`);
  expect((await fs.readFile(`docs/${tag}.txt`)).toString("utf8")).toBe(`written ${tag}\n`);
}

describe("BFS-9 RLS switch: a store that cached RLS off stops running inline SQL", () => {
  beforeAll(async () => {
    lockClient = new pg.Client({ connectionString: adminUrl() });
    lockClient.on("error", () => {});
    await lockClient.connect();
    await lockClient.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [SUITE_LOCK_KEY]);
    const present = await adminSql("SELECT rolname FROM pg_roles WHERE rolname = ANY($1)", [
      [...BRAINFS_ROLES],
    ]);
    if (present.length > 0) {
      throw new Error(
        `this file turns RLS on and must create ${BRAINFS_ROLES.join(", ")}; the server already has ${present.map((r) => r.rolname).join(", ")}`,
      );
    }
    testDb = await startTestPostgresContainer();
    admin = new pg.Pool({ connectionString: testDb.url, max: 2 });
    admin.on("error", () => {});
    await admin.query(`ALTER DATABASE ${ident(testDb.dbName)} SET track_functions = 'pl'`);
  });

  afterAll(async () => {
    try {
      await admin?.end();
      await dropTestDatabase(testDb);
      if (createdRoles) {
        for (const role of BRAINFS_ROLES) {
          const rows = await adminSql(
            "SELECT shobj_description(oid, 'pg_authid') AS mark FROM pg_roles WHERE rolname = $1",
            [role],
          );
          if (rows[0]?.mark === SUITE_MARK) await adminSql(`DROP ROLE ${ident(role)}`);
        }
      }
    } finally {
      if (lockClient) {
        await lockClient
          .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [SUITE_LOCK_KEY])
          .catch(() => undefined);
        await lockClient.end().catch(() => undefined);
      }
    }
  });

  it("BFS-9 RLS switch: a superuser databaseUrl store and a dbAdapter store move to the RPC path and fail closed on inline SQL", async () => {
    const db = testDb as TestDatabase;
    const su = await admin.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
    expect(su.rows[0]?.rolsuper, "the store login is a superuser, which bypasses RLS").toBe(true);

    // Both stores open with RLS off and cache it.
    const pgStore = await BrainFs.open({ workspaceId: "kernos", databaseUrl: db.url });
    const { adapter, sent, pool } = recordingAdapter(db.url);
    try {
      const adpStore = await BrainFs.open({ workspaceId: "kernos-adapter", dbAdapter: adapter });
      await seed(pgStore);
      await seed(adpStore);
      await driveReadsAndWrites(pgStore, "off-pg");
      const beforeOff = sent.length;
      await driveReadsAndWrites(adpStore, "off-adp");

      // RLS off: the reads and writes ran inline. Every inline statement carries the gate.
      const offCalls = await functionCalls(db.dbName);
      expect(appCalls(offCalls).filter((f) => INLINE_TWIN_RPCS.includes(f))).toEqual([]);
      expect(offCalls.get("app_commit_fs_turn") ?? 0).toBeGreaterThan(0);
      const offSql = sent.slice(beforeOff);
      expect(offSql.some((s) => s.sql.includes(GATE))).toBe(true);
      const ungated = sent.filter(
        (s) => !s.sql.includes(GATE) && !APP_CALL.test(s.sql) && !MODE_CHECK.test(s.sql),
      );
      expect(ungated.map((s) => s.sql)).toEqual([]);

      // Each store runs an inline read again, so it holds inline plans on live connections.
      expect((await pgStore.readFile("docs/a.txt")).toString("utf8")).toBe(
        "kernos alpha invoice\n",
      );
      expect((await adpStore.readFile("docs/a.txt")).toString("utf8")).toBe(
        "kernos alpha invoice\n",
      );

      // Claims taken now (an RPC on both paths) are released after the switch: release is the
      // first operation of each store then, so its first statement is an inline DELETE.
      const pgClaim = await pgStore.claimPaths("s-switch", ["docs/a.txt"], 600);
      const adpClaim = await adpStore.claimPaths("s-switch", ["docs/a.txt"], 600);

      // Another process turns RLS on.
      const report = cliMigrateWithRls(db.url);
      createdRoles = true;
      for (const role of BRAINFS_ROLES) {
        await adminSql(`COMMENT ON ROLE ${ident(role)} IS '${SUITE_MARK}'`);
      }
      expect(report.rlsEnabled).toBe(true);

      // The databaseUrl store: the same results, through the RPCs.
      const base = await functionCalls(db.dbName);
      expect(await pgStore.releaseClaim(pgClaim[0]?.claimId ?? "", "s-switch")).toBe(true);
      await driveReadsAndWrites(pgStore, "on-pg");
      const pgOn = delta(await functionCalls(db.dbName), base);
      expect(appCalls(pgOn)).toEqual(
        expect.arrayContaining([
          "app_read_files_batch",
          "app_list_files",
          "app_inspect_blob",
          "app_file_history_page",
          "app_get_files_batch",
          "app_stage_and_commit_fs_turn",
          "app_release_claim",
        ]),
      );

      // The dbAdapter store: every inline statement after the switch failed closed with the
      // gate's error, and the operations went through the RPCs.
      // Its first operation after the switch is a write, so the statement that fails closed is
      // an inline DELETE: nothing is written past RLS.
      const beforeOn = sent.length;
      expect(await adpStore.releaseClaim(adpClaim[0]?.claimId ?? "", "s-switch")).toBe(true);
      await adpStore.writeFile("docs/first-on.txt", "first after the switch\n");
      expect((await adpStore.readFile("docs/first-on.txt")).toString("utf8")).toBe(
        "first after the switch\n",
      );
      await driveReadsAndWrites(adpStore, "on-adp");
      const onSql = sent.slice(beforeOn);
      const inlineOn = onSql.filter((s) => s.sql.includes(GATE));
      expect(inlineOn.length).toBe(1);
      expect(inlineOn[0]?.sql.trimStart().startsWith("DELETE")).toBe(true);
      for (const s of inlineOn) {
        expect(s.code).toBe("55000");
        expect(s.message?.startsWith(GATE_MARKER)).toBe(true);
      }
      const rpcOn = onSql
        .filter((s) => APP_CALL.test(s.sql))
        .map((s) => s.sql.match(APP_CALL)?.[0]);
      expect(rpcOn).toEqual(
        expect.arrayContaining([
          "app_release_claim(",
          "app_read_blob_slice(",
          "app_list_files(",
          "app_inspect_blob(",
        ]),
      );

      // Workspaces stay apart on the RLS path.
      await expect(adpStore.readFile("docs/on-pg.txt")).rejects.toThrow();
      expect((await pgStore.listFiles("docs")).map((f) => f.path)).not.toContain("docs/on-adp.txt");
    } finally {
      await pool.end().catch(() => undefined);
    }
  });
});
