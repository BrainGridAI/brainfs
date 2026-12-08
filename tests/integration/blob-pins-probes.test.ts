import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// BFS-15 R9 and R12: a pin authorizes each digest with EXISTS probes on fs_files and
// fs_commit_changes for (workspace_id, sha256), as a commit does. Each probe must seek an index
// on both columns, so a digest that many other workspaces hold costs one index lookup, not a
// read of every row that names it. The scope rule in SQL matches the Rust rule (K5).

const DOCKER_ENV = {
  ...process.env,
  PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

const MIGRATIONS = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../migrations");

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
      `brainfs-probes-${process.pid}`,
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

type PlanNode = { [key: string]: unknown; Plans?: PlanNode[] };

function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

const D = "d".repeat(64);

describe("BFS-15 pin authorization probes", () => {
  beforeAll(async () => {
    if (process.env.TEST_DATABASE_URL) {
      databaseUrl = process.env.TEST_DATABASE_URL;
    } else {
      const started = startTestPostgresContainer();
      managedContainerId = started.containerId;
      databaseUrl = started.url;
    }
    pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    // Apply this tree's migration files in order, so the test reads the indexes of the SQL
    // under test and needs no built addon.
    for (const file of readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      await pool.query(readFileSync(resolve(MIGRATIONS, file), "utf8"));
    }
    // D is held by 400 other workspaces; kernos holds 2,000 other blobs and not D.
    await pool.query(`
      INSERT INTO fs_blobs (sha256, byte_size, content, ref_count)
      VALUES ('${D}', 1, 'd', 1200)
      ON CONFLICT DO NOTHING;
      INSERT INTO fs_blobs (sha256, byte_size, content, ref_count)
      SELECT encode(sha256(convert_to('probe-' || g, 'UTF8')), 'hex'), 1, 'k', 1
      FROM generate_series(1, 2000) AS g
      ON CONFLICT DO NOTHING;
      INSERT INTO fs_workspaces (workspace_id)
      SELECT 'other-' || g FROM generate_series(1, 400) AS g
      UNION ALL SELECT 'kernos'
      ON CONFLICT DO NOTHING;
      INSERT INTO fs_commits (workspace_id, session_id, turn_id)
      SELECT workspace_id, 's', 't' FROM fs_workspaces
      WHERE workspace_id = 'kernos' OR workspace_id LIKE 'other-%';
      INSERT INTO fs_files (workspace_id, path, sha256, byte_size, commit_id)
      SELECT c.workspace_id, 'd.bin', '${D}', 1, c.commit_id
      FROM fs_commits c WHERE c.workspace_id LIKE 'other-%';
      INSERT INTO fs_commit_changes (commit_id, workspace_id, path, op, sha256, previous_sha256, byte_size)
      SELECT c.commit_id, c.workspace_id, 'd.bin', 'write', '${D}', '${D}', 1
      FROM fs_commits c WHERE c.workspace_id LIKE 'other-%';
      INSERT INTO fs_files (workspace_id, path, sha256, byte_size, commit_id)
      SELECT 'kernos', 'f' || g || '.bin', encode(sha256(convert_to('probe-' || g, 'UTF8')), 'hex'), 1, c.commit_id
      FROM generate_series(1, 2000) AS g, fs_commits c WHERE c.workspace_id = 'kernos';
      INSERT INTO fs_commit_changes (commit_id, workspace_id, path, op, sha256, previous_sha256, byte_size)
      SELECT c.commit_id, 'kernos', 'f' || g || '.bin', 'write',
             encode(sha256(convert_to('probe-' || g, 'UTF8')), 'hex'),
             encode(sha256(convert_to('probe-' || g, 'UTF8')), 'hex'), 1
      FROM generate_series(1, 2000) AS g, fs_commits c WHERE c.workspace_id = 'kernos';
      ANALYZE fs_files;
      ANALYZE fs_commit_changes;
    `);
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

  const probes: Array<[string, string, string]> = [
    [
      "fs_files by sha256",
      "SELECT 1 FROM fs_files f WHERE f.workspace_id = 'kernos' AND f.sha256 = '%D%'",
      "sha256",
    ],
    [
      "fs_commit_changes by sha256",
      "SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = 'kernos' AND cc.sha256 IS NOT NULL AND cc.sha256 = '%D%'",
      "sha256",
    ],
    [
      "fs_commit_changes by previous_sha256",
      "SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = 'kernos' AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = '%D%'",
      "previous_sha256",
    ],
  ];

  it("seeds digest D in 400 other workspaces and 2,000 other blobs in kernos", async () => {
    const files = await pool.query(
      `SELECT count(*) FILTER (WHERE sha256 = $1)::int AS d, count(*) FILTER (WHERE workspace_id = 'kernos')::int AS k FROM fs_files`,
      [D],
    );
    expect(files.rows[0]).toEqual({ d: 400, k: 2000 });
  });

  for (const [label, probe, column] of probes) {
    it(`the ${label} probe seeks an index on (${column}, workspace_id)`, async () => {
      const sql = probe.replace("%D%", D);
      const client = await pool.connect();
      let res: pg.QueryResult;
      try {
        // Force index access, so the plan shows which columns the index seeks on.
        await client.query("SET enable_seqscan = off");
        res = await client.query(`EXPLAIN (FORMAT JSON) SELECT EXISTS (${sql}) AS hit`);
      } finally {
        await client.query("RESET enable_seqscan");
        client.release();
      }
      const plan = (res.rows[0] as { "QUERY PLAN": Array<{ Plan: PlanNode }> })["QUERY PLAN"][0]
        ?.Plan as PlanNode;
      const all = nodes(plan);
      const seek = all.find((n) => typeof n["Index Cond"] === "string");
      const cond = String(seek?.["Index Cond"] ?? "");
      expect(cond, JSON.stringify(plan)).toContain("workspace_id");
      expect(cond, JSON.stringify(plan)).toContain(`${column} =`);
      expect(
        all.filter((n) => n.Filter !== undefined),
        JSON.stringify(plan),
      ).toEqual([]);
    });
  }

  // BFS-15 K5: a direct SQL caller gets the rule the stores apply in Rust (pins.rs
  // validate_scope): a scope of only Unicode White_Space is blank, whatever the database locale.
  for (const [label, scope] of [
    ["U+00A0", "\u00a0"],
    ["U+2003", "\u2003"],
    ["U+3000 and U+0085", "\u3000\u0085"],
  ] as const) {
    it(`app_pin_blobs and the fs_blob_pins CHECK refuse a scope of only ${label}`, async () => {
      const res = await pool.query("SELECT app_pin_blobs('kernos', $1, ARRAY[$2]) AS r", [
        scope,
        D,
      ]);
      expect((res.rows[0] as { r: { ok: boolean; code: string } }).r).toMatchObject({
        ok: false,
        code: "invalid_argument",
      });
      await expect(
        pool.query("INSERT INTO fs_blob_pins (scope_id, sha256) VALUES ($1, $2)", [scope, D]),
      ).rejects.toMatchObject({ code: "23514" });
    });
  }

  it("app_pin_scope_error accepts a scope with one character that is not white space", async () => {
    const res = await pool.query("SELECT app_pin_scope_error($1) AS r", ["braingit:\u00a0x"]);
    expect((res.rows[0] as { r: unknown }).r).toBeNull();
  });
});
