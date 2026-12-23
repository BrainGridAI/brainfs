import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrainFs } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { ident } from "./helpers/global-setup-postgres.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-9: with RLS off the commit RPCs stage, authorize and recount blobs inline (no
// _brainfs_definer_* call and no workspace context), as origin/dev does; with RLS on they keep
// the definer helpers. Both branches must give the same results: reference counts, refusal of
// a blob of another workspace, quota, and compare-and-set.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_BIN = join(REPO_ROOT, "target/debug/brainfs");
/** The RLS suite's lock and mark: this file turns RLS on, which creates the cluster roles. */
const SUITE_LOCK_KEY = "brainfs-bfs9-postgres-rls-suite";
const SUITE_MARK = "brainfs-bfs9-rls-suite";
const BRAINFS_ROLES = ["brainfs_app", "brainfs_admin"] as const;

const ALPHA = "alpha shared by a.txt and b.txt\n";
const BETA = "beta replaces b.txt\n";
const GAMMA = "gamma is deleted\n";
const RIVAL = "rival secret bytes\n";

let lockClient: pg.Client | null = null;
let offDb: TestDatabase | null = null;
let onDb: TestDatabase | null = null;
let createdRoles = false;

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function adminUrl(): string {
  const shared = inject("brainfsTestPg");
  if (!shared) throw new Error("no shared test Postgres: run this file in the integration project");
  return shared.adminUrl;
}

async function sql(
  url: string,
  text: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}

/** Function call counts of a database, after every client backend has exited. */
async function functionCalls(db: TestDatabase): Promise<Map<string, number>> {
  await sql(
    db.url,
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
    [db.dbName],
  );
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const live = await sql(
      db.url,
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [db.dbName],
    );
    if (live[0]?.n === 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const rows = await sql(db.url, "SELECT funcname, calls FROM pg_stat_user_functions");
  return new Map(rows.map((r) => [String(r.funcname), Number(r.calls)]));
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    return String((err as { code?: string }).code ?? (err as Error).message);
  }
}

/** The same commits on one database; returns what both branches must agree on. */
async function scenario(db: TestDatabase): Promise<Record<string, unknown>> {
  const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: db.url, maxBytes: 4096 });
  const t1 = fs.beginTurn({ sessionId: "s", turnId: "t1" });
  await t1.writeFile("a.txt", ALPHA);
  await t1.writeFile("b.txt", ALPHA);
  await t1.writeFile("c.txt", GAMMA);
  await t1.commit("three files");
  const t2 = fs.beginTurn({ sessionId: "s", turnId: "t2" });
  await t2.writeFile("b.txt", BETA, { expectedHash: sha256Hex(ALPHA) });
  await t2.commit("replace b");
  const t3 = fs.beginTurn({ sessionId: "s", turnId: "t3" });
  await t3.deleteFile("c.txt");
  await t3.commit("delete c");

  // Compare-and-set: a stale expected hash refuses the whole turn.
  const cas = fs.beginTurn({ sessionId: "s", turnId: "t-cas" });
  await cas.writeFile("a.txt", "stale write\n", { expectedHash: sha256Hex("not the content") });
  const casCode = await codeOf(cas.commit("stale"));

  // Quota: 4096 bytes in all.
  const big = fs.beginTurn({ sessionId: "s", turnId: "t-quota" });
  await big.writeFile("big.bin", "q".repeat(5000));
  const quotaCode = await codeOf(big.commit("over quota"));

  // A blob that only another workspace holds is refused, even by digest and size.
  const rival = await BrainFs.open({ workspaceId: "rival", databaseUrl: db.url });
  await rival.writeFile("secret.txt", RIVAL);
  const stolen = await sql(
    db.url,
    "SELECT app_commit_fs_turn($1, 's', 't-steal', 0, false, 'steal', 4096, $2::jsonb) AS out",
    [
      "kernos",
      JSON.stringify([
        { op: "write", path: "stolen.txt", sha256: sha256Hex(RIVAL), byteSize: RIVAL.length },
      ]),
    ],
  );
  const stolenOut = stolen[0]?.out as { ok: boolean; code?: string };

  const refs = await sql(
    db.url,
    "SELECT sha256, ref_count::int AS ref_count FROM fs_blobs WHERE sha256 = ANY($1) ORDER BY sha256",
    [[ALPHA, BETA, GAMMA, RIVAL].map(sha256Hex)],
  );
  const label = new Map([ALPHA, BETA, GAMMA, RIVAL].map((c) => [sha256Hex(c), c.split(" ")[0]]));
  return {
    files: (await fs.listFiles()).map((f) => `${f.path}:${f.byteSize}`),
    usedBytes: (await fs.stat()).usedBytes,
    refCounts: Object.fromEntries(refs.map((r) => [label.get(String(r.sha256)), r.ref_count])),
    cas: casCode,
    quota: quotaCode,
    stolen: { ok: stolenOut.ok, code: stolenOut.code },
    rivalFiles: (await rival.listFiles()).map((f) => f.path),
  };
}

describe("BFS-9 commit RPC: RLS off works inline, RLS on through the definer helpers, same results", () => {
  beforeAll(async () => {
    lockClient = new pg.Client({ connectionString: adminUrl() });
    lockClient.on("error", () => {});
    await lockClient.connect();
    await lockClient.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [SUITE_LOCK_KEY]);
    const present = await sql(adminUrl(), "SELECT rolname FROM pg_roles WHERE rolname = ANY($1)", [
      [...BRAINFS_ROLES],
    ]);
    if (present.length > 0) {
      throw new Error(
        `this file turns RLS on and must create ${BRAINFS_ROLES.join(", ")}; the server already has ${present.map((r) => r.rolname).join(", ")}`,
      );
    }
    offDb = await startTestPostgresContainer();
    onDb = await startTestPostgresContainer();
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.BRAINFS_DATABASE_URL;
    delete env.BRAINFS_WORKSPACE;
    const res = spawnSync(
      CLI_BIN,
      ["--database-url", onDb.url, "migrate", "--with-search", "--with-rls"],
      { encoding: "utf8", env },
    );
    createdRoles = true;
    for (const role of BRAINFS_ROLES) {
      const exists = await sql(adminUrl(), "SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      if (exists.length > 0)
        await sql(adminUrl(), `COMMENT ON ROLE ${ident(role)} IS '${SUITE_MARK}'`);
    }
    if (res.status !== 0) throw new Error(`migrate --with-rls failed: ${res.stderr}`);
    for (const db of [offDb, onDb]) {
      await sql(db.url, `ALTER DATABASE ${ident(db.dbName)} SET track_functions = 'pl'`);
    }
  });

  afterAll(async () => {
    try {
      await dropTestDatabase(offDb);
      await dropTestDatabase(onDb);
      if (createdRoles) {
        for (const role of BRAINFS_ROLES) {
          const rows = await sql(
            adminUrl(),
            "SELECT shobj_description(oid, 'pg_authid') AS mark FROM pg_roles WHERE rolname = $1",
            [role],
          );
          if (rows[0]?.mark === SUITE_MARK) await sql(adminUrl(), `DROP ROLE ${ident(role)}`);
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

  it("BFS-9 commit: no _brainfs_definer_* call with RLS off, and the same ref counts, refusal, quota and CAS as with RLS on", async () => {
    const off = offDb as TestDatabase;
    const on = onDb as TestDatabase;
    const offResult = await scenario(off);
    const onResult = await scenario(on);

    expect(offResult).toEqual({
      files: [`a.txt:${ALPHA.length}`, `b.txt:${BETA.length}`],
      usedBytes: ALPHA.length + BETA.length,
      // alpha: a.txt + 2 changes (t1 a, t1 b) + b's t2 change as previous digest = 4;
      // beta: b.txt + its t2 change = 2; gamma: its t1 change + its t3 delete change = 2.
      refCounts: { alpha: 4, beta: 2, gamma: 2, rival: 2 },
      cas: "cas_conflict",
      quota: "quota_exceeded",
      stolen: { ok: false, code: "not_found" },
      rivalFiles: ["secret.txt"],
    });
    expect(onResult).toEqual(offResult);

    const offCalls = await functionCalls(off);
    const onCalls = await functionCalls(on);
    const definer = (calls: Map<string, number>) =>
      [...calls.keys()].filter((f) => f.startsWith("_brainfs_definer_")).sort();
    expect(offCalls.get("app_commit_fs_turn_impl") ?? 0).toBeGreaterThanOrEqual(5);
    expect(definer(offCalls)).toEqual([]);
    expect(offCalls.get("app_enter_workspace") ?? 0).toBe(0);
    // Positive control: the RLS-on branch runs the helpers.
    expect(definer(onCalls)).toEqual(
      expect.arrayContaining([
        "_brainfs_definer_lock_authorized_blobs",
        "_brainfs_definer_recompute_blob_ref_counts",
        "_brainfs_definer_stage_inline_blobs",
      ]),
    );
  });

  it("BFS-9 commit, RLS on: the blob helpers keep one generic plan that probes per digest, never a hash of the workspace", async () => {
    const on = onDb as TestDatabase;
    const fs = await BrainFs.open({ workspaceId: "plans", databaseUrl: on.url });
    for (let i = 0; i < 3; i++) {
      const t = fs.beginTurn({ sessionId: "s", turnId: `plan-${i}` });
      await t.writeFile("p.txt", `plan version ${i}\n`);
      await t.commit(`plan ${i}`);
    }

    // A custom plan per call replanned on every commit (about 0.2 ms once history grew).
    const config = await sql(
      on.url,
      "SELECT proname, proconfig FROM pg_proc WHERE proname = ANY($1) ORDER BY proname",
      [["_brainfs_definer_lock_authorized_blobs", "_brainfs_definer_recompute_blob_ref_counts"]],
    );
    expect(config).toHaveLength(2);
    for (const row of config) {
      expect(row.proconfig, String(row.proname)).toContain("plan_cache_mode=force_generic_plan");
    }

    // A hashed subplan reads every row of the workspace on each call: O(history) per commit.
    const client = new pg.Client({ connectionString: on.url });
    client.on("error", () => {});
    const notices: string[] = [];
    client.on("notice", (n) => notices.push(n.message ?? ""));
    await client.connect();
    try {
      await client.query("LOAD 'auto_explain'");
      await client.query("SET auto_explain.log_min_duration = 0");
      await client.query("SET auto_explain.log_nested_statements = on");
      await client.query("SET auto_explain.log_level = notice");
      await client.query("SET plan_cache_mode = force_generic_plan");
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.workspace_id', 'plans', true)");
      const shas = (
        await client.query(
          "SELECT array_agg(DISTINCT s) AS shas FROM fs_commit_changes cc, LATERAL (VALUES (cc.sha256), (cc.previous_sha256)) v(s) WHERE cc.workspace_id = 'plans' AND s IS NOT NULL",
        )
      ).rows[0]?.shas as string[];
      expect(shas.length).toBeGreaterThanOrEqual(3);
      await client.query("SELECT _brainfs_definer_lock_authorized_blobs('plans', $1)", [shas]);
      await client.query("SELECT _brainfs_definer_recompute_blob_ref_counts($1, $1)", [shas]);
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
    const helperPlans = notices.filter(
      (n) => n.includes("WITH locked_blobs") || n.includes("WITH computed"),
    );
    expect(helperPlans).toHaveLength(2);
    for (const plan of helperPlans) expect(plan).not.toContain("hashed SubPlan");
  });
});
