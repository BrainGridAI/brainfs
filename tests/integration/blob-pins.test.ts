import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BrainFs,
  type BrainFsDbAdapter,
  type BrainFsObjectStore,
  type BrainFsOptions,
  BrainFsSdkError,
} from "@braingrid/brainfs";
import { createGatewayHandler, type GatewayFetchHandler } from "@braingrid/brainfs/gateway";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// BFS-15: blob pins on the Postgres stores. Every scenario runs against a Docker Postgres
// container (or TEST_DATABASE_URL). The `dbAdapter` rows use an async adapter over `pg` that
// runs queries concurrently and passes DDL through unwrapped.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const DOCKER_ENV = {
  ...process.env,
  PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};
const GW_SECRET = "brainfs-bfs15-gateway-hmac-secret-32b";
const OBJECT_SIZE = 300_000;
const BIG_SIZE = 52_428_800;

type StoreKind = "databaseUrl" | "dbAdapter";

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function uid(): string {
  return randomUUID().slice(0, 8);
}

function randomDigest(): string {
  return randomBytes(32).toString("hex");
}

/** An in-memory object store that counts its calls. */
class CountingObjectStore implements BrainFsObjectStore {
  readonly objects = new Map<string, Buffer>();
  puts = 0;
  gets = 0;

  put(key: string, bytes: Buffer | Uint8Array): void {
    this.puts += 1;
    this.objects.set(key, Buffer.from(bytes));
  }

  get(key: string): Buffer | null {
    this.gets += 1;
    return this.objects.get(key) ?? null;
  }

  delete(key: string): void {
    this.objects.delete(key);
  }

  resetCounts(): void {
    this.puts = 0;
    this.gets = 0;
  }
}

let databaseUrl = "";
let managedContainerId: string | null = null;
let pool: pg.Pool;
const objectStore = new CountingObjectStore();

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

async function openFs(
  kind: StoreKind,
  workspaceId: string,
  extra: Partial<BrainFsOptions> = {},
): Promise<BrainFs> {
  const base = { workspaceId, objectStore, ...extra };
  return kind === "databaseUrl"
    ? BrainFs.open({ ...base, databaseUrl })
    : BrainFs.open({ ...base, dbAdapter: poolAdapter(pool) });
}

async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query(sql, params)).rows as T[];
}

async function commitFiles(fs: BrainFs, files: Record<string, Buffer>): Promise<void> {
  const turn = fs.beginTurn({ sessionId: "s-pins", turnId: `t-${uid()}` });
  for (const [path, bytes] of Object.entries(files)) {
    await turn.writeFile(path, bytes);
  }
  await turn.commit("write");
}

async function deleteFiles(fs: BrainFs, paths: string[]): Promise<void> {
  const turn = fs.beginTurn({ sessionId: "s-pins", turnId: `t-${uid()}` });
  for (const path of paths) {
    await turn.deleteFile(path);
  }
  await turn.commit("delete");
}

/** Commits one file and returns the digest of its bytes. */
async function commitBlob(fs: BrainFs, path: string, bytes: Buffer): Promise<string> {
  await commitFiles(fs, { [path]: bytes });
  return sha256Hex(bytes);
}

async function refCount(sha: string): Promise<number | null> {
  const rows = await q<{ ref_count: string }>("SELECT ref_count FROM fs_blobs WHERE sha256 = $1", [
    sha,
  ]);
  return rows.length ? Number(rows[0]?.ref_count) : null;
}

async function blobRow(sha: string): Promise<{
  content: Buffer | null;
  storage_key: string | null;
  pending_until: Date | null;
} | null> {
  const rows = await q<{
    content: Buffer | null;
    storage_key: string | null;
    pending_until: Date | null;
  }>("SELECT content, storage_key, pending_until FROM fs_blobs WHERE sha256 = $1", [sha]);
  return rows[0] ?? null;
}

async function scopePins(scope: string): Promise<string[]> {
  const rows = await q<{ sha256: string }>(
    "SELECT sha256 FROM fs_blob_pins WHERE scope_id = $1 ORDER BY sha256",
    [scope],
  );
  return rows.map((r) => r.sha256);
}

/** "Past the staging window": blob and staging rows 16 minutes into the past. */
async function pastWindow(shas: string[]): Promise<void> {
  await q(
    "UPDATE fs_blobs SET pending_until = now() - interval '16 minutes' WHERE sha256 = ANY($1) AND pending_until IS NOT NULL",
    [shas],
  );
  await q(
    "UPDATE fs_workspace_blobs SET pending_until = now() - interval '16 minutes', staged_at = now() - interval '16 minutes' WHERE sha256 = ANY($1)",
    [shas],
  );
}

async function deleteWorkspaceRow(workspaceId: string): Promise<void> {
  await q("DELETE FROM fs_workspaces WHERE workspace_id = $1", [workspaceId]);
}

/** Seeds `n` inline blobs with a live staging authorization in `workspaceId`. */
async function seedStagedInline(workspaceId: string, n: number): Promise<string[]> {
  const tag = uid();
  await q("INSERT INTO fs_workspaces (workspace_id) VALUES ($1) ON CONFLICT DO NOTHING", [
    workspaceId,
  ]);
  const rows = await q<{ sha256: string }>(
    `WITH src AS (
       SELECT convert_to($1 || ':' || g::text, 'UTF8') AS c
       FROM generate_series(1, $2::int) AS g
     )
     INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until)
     SELECT encode(sha256(c), 'hex'), length(c), c, NULL, 0, now() + interval '15 minutes'
     FROM src
     RETURNING sha256`,
    [tag, n],
  );
  const shas = rows.map((r) => r.sha256).sort();
  await q(
    `INSERT INTO fs_workspace_blobs (workspace_id, sha256, staged_at, pending_until)
     SELECT $1, s, now(), now() + interval '15 minutes' FROM unnest($2::text[]) AS s`,
    [workspaceId, shas],
  );
  return shas;
}

async function expectSdkError(
  promise: Promise<unknown>,
  code: string,
  sha256s?: string[],
): Promise<BrainFsSdkError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught, `expected ${code}`).toBeInstanceOf(BrainFsSdkError);
  const err = caught as BrainFsSdkError;
  expect(err.code).toBe(code);
  if (sha256s) {
    expect(err.sha256s).toEqual(sha256s);
  }
  return err;
}

async function expectRefFormula(sha: string, pins?: number): Promise<void> {
  const [r] = await q<{ rc: number; files: number; changes: number; pins: number }>(
    `SELECT b.ref_count::int AS rc,
            (SELECT count(*) FROM fs_files f WHERE f.sha256 = $1)::int AS files,
            (SELECT count(*) FROM (
               SELECT commit_id, path FROM fs_commit_changes WHERE sha256 = $1
               UNION
               SELECT commit_id, path FROM fs_commit_changes WHERE previous_sha256 = $1
             ) u)::int AS changes,
            (SELECT count(*) FROM fs_blob_pins WHERE sha256 = $1)::int AS pins
     FROM fs_blobs b WHERE b.sha256 = $1`,
    [sha],
  );
  expect(r).toBeDefined();
  if (pins !== undefined) expect(r?.pins).toBe(pins);
  expect(r?.rc, `ref_count of ${sha}`).toBe((r?.pins ?? 0) + (r?.files ?? 0) + (r?.changes ?? 0));
}

function gatewayFor(fs: BrainFs, extra: BrainFs[] = []): GatewayFetchHandler {
  return createGatewayHandler({ fs, signingSecret: GW_SECRET, workspaces: extra });
}

async function tokenFor(
  gw: GatewayFetchHandler,
  workspaceId: string,
  readRoots?: string[],
): Promise<string> {
  const tok = await gw.mintToken({
    workspaceId,
    sessionId: `s-${uid()}`,
    ...(readRoots ? { readRoots } : {}),
  });
  return tok.accessToken;
}

async function putBlob(gw: GatewayFetchHandler, token: string, bytes: Buffer): Promise<string> {
  const sha = sha256Hex(bytes);
  const res = await gw(
    new Request(`http://gw.local/v1/blobs/${sha}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
      body: bytes,
    }),
  );
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  return sha;
}

async function commitByDigest(
  gw: GatewayFetchHandler,
  token: string,
  files: Array<{ path: string; sha256: string; byteSize: number }>,
): Promise<Response> {
  return gw(
    new Request("http://gw.local/v1/commits", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        turnId: `restore-${uid()}`,
        message: "commit by digest",
        mutations: files.map((f) => ({
          op: "write",
          path: f.path,
          sha256: f.sha256,
          byteSize: f.byteSize,
        })),
      }),
    }),
  );
}

describe("BFS-15 blob pins on the Postgres stores", () => {
  beforeAll(async () => {
    if (process.env.TEST_DATABASE_URL) {
      databaseUrl = process.env.TEST_DATABASE_URL;
    } else {
      const started = startTestPostgresContainer();
      managedContainerId = started.containerId;
      databaseUrl = started.url;
    }
    pool = new pg.Pool({ connectionString: databaseUrl, max: 40 });
    await BrainFs.open({ workspaceId: "bootstrap-pins", databaseUrl, migrate: true });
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

  describe("J1 Keep shared blobs alive", () => {
    const ac2: Array<[number, StoreKind, number, "delete-file" | "delete-workspace", string]> = [
      [1, "databaseUrl", 1024, "delete-file", "1"],
      [2, "databaseUrl", OBJECT_SIZE, "delete-file", "1"],
      [3, "databaseUrl", 1024, "delete-workspace", "at least 1"],
      [4, "databaseUrl", OBJECT_SIZE, "delete-workspace", "at least 1"],
      [5, "dbAdapter", 1024, "delete-file", "1"],
      [6, "dbAdapter", OBJECT_SIZE, "delete-workspace", "at least 1"],
    ];
    for (const [row, kind, size, event, refs] of ac2) {
      it(`BFS-15 AC2.${row}: ${kind}, ${size}-byte blob, ${event}, ref_count ${refs}`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const rival = await openFs(kind, `rival-${id}`);
        const bytes = randomBytes(size);
        const x = await commitBlob(kernos, "src/a.bin", bytes);
        await kernos.pinBlobs(`braingit:kernos-repo-${id}`, [x]);
        const before = await blobRow(x);
        if (event === "delete-file") {
          await deleteFiles(kernos, ["src/a.bin"]);
        } else {
          await deleteWorkspaceRow(kernos.workspaceId);
        }
        const g1 = await kernos.gcBlobs({ retainCommits: 0 });
        const g2 = await rival.gcBlobs({ retainCommits: 0 });
        expect(g1.deletedBlobs).not.toContain(x);
        expect(g2.deletedBlobs).not.toContain(x);
        const rc = await refCount(x);
        if (refs === "1") {
          expect(rc).toBe(1);
        } else {
          expect(rc).toBeGreaterThanOrEqual(1);
        }
        const after = await blobRow(x);
        if (size <= 262_144) {
          expect(Buffer.from(after?.content ?? []).equals(bytes)).toBe(true);
        } else {
          expect(after?.storage_key).toBe(before?.storage_key);
          expect(objectStore.objects.has(after?.storage_key ?? "")).toBe(true);
        }
      });
    }

    it("BFS-15 AC3: A blob staged and pinned inside the staging window outlives the window", async () => {
      const id = uid();
      const kernos = await openFs("databaseUrl", `kernos-${id}`);
      const gw = gatewayFor(kernos);
      const token = await tokenFor(gw, kernos.workspaceId);
      const y = await putBlob(gw, token, randomBytes(OBJECT_SIZE));
      await kernos.pinBlobs(`braingit:kernos-repo-${id}`, [y]);
      await pastWindow([y]);
      await kernos.gcBlobs({ retainCommits: 0 });
      const wb = await q(
        "SELECT 1 FROM fs_workspace_blobs WHERE workspace_id = $1 AND sha256 = $2",
        [kernos.workspaceId, y],
      );
      expect(wb).toHaveLength(0);
      expect(await refCount(y)).toBe(1);
      const row = await blobRow(y);
      expect(objectStore.objects.has(row?.storage_key ?? "")).toBe(true);
    });

    for (const [row, kind] of [
      [1, "databaseUrl"],
      [2, "dbAdapter"],
    ] as const) {
      it(`BFS-15 AC21.${row}: ${kind} re-staging a pinned-only blob protects it until its commit`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const rival = await openFs(kind, `rival-${id}`);
        const scope = `braingit:a-${id}`;
        const bytes = randomBytes(OBJECT_SIZE);
        const x = await commitBlob(kernos, "src/x0.bin", bytes);
        await kernos.pinBlobs(scope, [x]);
        await deleteFiles(kernos, ["src/x0.bin"]);
        await kernos.gcBlobs({ retainCommits: 0 });
        expect(await refCount(x)).toBe(1);
        expect((await blobRow(x))?.pending_until).toBeNull();

        const gw = gatewayFor(kernos);
        const token = await tokenFor(gw, kernos.workspaceId);
        await putBlob(gw, token, bytes);
        await kernos.unpinBlobs(scope, [x]);
        const gc = await rival.gcBlobs({ retainCommits: 0 });

        const pendingUntil = (await blobRow(x))?.pending_until;
        expect(pendingUntil).not.toBeNull();
        expect((pendingUntil as Date).getTime()).toBeGreaterThanOrEqual(Date.now() + 14 * 60_000);
        expect(gc.deletedBlobs).not.toContain(x);
        const res = await commitByDigest(gw, token, [
          { path: "src/x.bin", sha256: x, byteSize: OBJECT_SIZE },
        ]);
        expect(res.status, await res.clone().text()).toBe(200);
      });
    }
  });

  describe("R2 ref_count counts pins at every recompute", () => {
    const ac4: Array<[number, StoreKind, string, number]> = [
      [1, "databaseUrl", "a commit deletes src/a.bin", 2],
      [2, "databaseUrl", "the final commit of t1 collapses its checkpoints", 2],
      [3, "databaseUrl", "gcBlobs runs with retainCommits 0", 2],
      [4, "dbAdapter", "gcBlobs runs with retainCommits 0", 2],
      [5, "databaseUrl", "pinBlobs(braingit:c, [X]) runs", 3],
      [6, "databaseUrl", "unpinBlobs(braingit:a, [X]) runs", 1],
      [7, "databaseUrl", "unpinScope(braingit:b) runs", 1],
    ];
    for (const [row, kind, act, pins] of ac4) {
      it(`BFS-15 AC4.${row}: ${kind}, ${act}, ref_count counts ${pins} pins`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const a = `braingit:a-${id}`;
        const b = `braingit:b-${id}`;
        const bytes = randomBytes(1024);
        const x = sha256Hex(bytes);
        if (row === 1) {
          await commitFiles(kernos, { "src/a.bin": bytes });
          await kernos.pinBlobs(a, [x]);
          await kernos.pinBlobs(b, [x]);
          await deleteFiles(kernos, ["src/a.bin"]);
        } else if (row === 2) {
          const turn = kernos.beginTurn({ sessionId: "s-cp", turnId: `t1-${id}` });
          await turn.writeFile("src/a.bin", bytes);
          await turn.checkpoint(true);
          await kernos.pinBlobs(a, [x]);
          await kernos.pinBlobs(b, [x]);
          await turn.writeFile("src/b.bin", bytes);
          await turn.checkpoint(true);
          await turn.writeFile("src/c.txt", "final");
          await turn.commit("collapse");
        } else if (row === 3 || row === 4) {
          await commitFiles(kernos, { "src/a.bin": bytes });
          await kernos.pinBlobs(a, [x]);
          await kernos.pinBlobs(b, [x]);
          await deleteFiles(kernos, ["src/a.bin"]);
          await kernos.gcBlobs({ retainCommits: 0 });
        } else {
          const gw = gatewayFor(kernos);
          await putBlob(gw, await tokenFor(gw, kernos.workspaceId), bytes);
          await kernos.pinBlobs(a, [x]);
          await kernos.pinBlobs(b, [x]);
          if (row === 5) {
            await kernos.pinBlobs(`braingit:c-${id}`, [x]);
          } else if (row === 6) {
            await kernos.unpinBlobs(a, [x]);
          } else {
            await kernos.unpinScope(b);
          }
        }
        await expectRefFormula(x, pins);
      });
    }
  });

  describe("R3 A pin batch is all or nothing", () => {
    type Ac5Row = {
      row: number;
      label: string;
      scope?: string;
      digests: (ctx: Ac5Ctx) => string[];
      expect: (call: Promise<unknown>, ctx: Ac5Ctx) => Promise<void>;
      pinsAfter: (ctx: Ac5Ctx) => string[];
    };
    type Ac5Ctx = {
      p1: string;
      p2: string;
      z1: string;
      z2: string;
      claimed: string;
      staged: string[];
    };
    const ac5: Ac5Row[] = [
      {
        row: 1,
        label: "[P1, P2] returns pinned 2, alreadyPinned 0",
        digests: (c) => [c.p1, c.p2],
        expect: async (call) => {
          expect(await call).toEqual({ pinned: 2, alreadyPinned: 0 });
        },
        pinsAfter: (c) => [c.p1, c.p2].sort(),
      },
      {
        row: 2,
        label: '[P1, "ABC"] fails with invalid_argument',
        digests: (c) => [c.p1, "ABC"],
        expect: async (call) => {
          await expectSdkError(call, "invalid_argument");
        },
        pinsAfter: () => [],
      },
      {
        row: 3,
        label: "[P1, Z2, Z1] fails with blob_not_found and sha256s [Z1, Z2]",
        digests: (c) => [c.p1, c.z2, c.z1],
        expect: async (call, c) => {
          await expectSdkError(call, "blob_not_found", [c.z1, c.z2]);
        },
        pinsAfter: () => [],
      },
      {
        row: 4,
        label: "[P1, a digest whose GC claim is active] fails with blob_not_found",
        digests: (c) => [c.p1, c.claimed],
        expect: async (call, c) => {
          await expectSdkError(call, "blob_not_found", [c.claimed]);
        },
        pinsAfter: () => [],
      },
      {
        row: 5,
        label: "[P1, a digest whose GC claim expired] fails with blob_not_found",
        digests: (c) => [c.p1, c.claimed],
        expect: async (call, c) => {
          await expectSdkError(call, "blob_not_found", [c.claimed]);
        },
        pinsAfter: () => [],
      },
      {
        row: 6,
        label: 'scope "   " fails with invalid_argument',
        scope: "   ",
        digests: (c) => [c.p1],
        expect: async (call) => {
          await expectSdkError(call, "invalid_argument");
        },
        pinsAfter: () => [],
      },
      {
        row: 7,
        label: 'scope "\\t\\n" fails with invalid_argument',
        scope: "\t\n",
        digests: (c) => [c.p1],
        expect: async (call) => {
          await expectSdkError(call, "invalid_argument");
        },
        pinsAfter: () => [],
      },
      {
        row: 8,
        label: "a 513-character scope fails with invalid_argument",
        scope: "s".repeat(513),
        digests: (c) => [c.p1],
        expect: async (call) => {
          await expectSdkError(call, "invalid_argument");
        },
        pinsAfter: () => [],
      },
      {
        row: 9,
        label: "10,000 distinct staged digests return pinned 10000",
        digests: (c) => c.staged.slice(0, 10_000),
        expect: async (call) => {
          expect(await call).toEqual({ pinned: 10_000, alreadyPinned: 0 });
        },
        pinsAfter: (c) => c.staged.slice(0, 10_000),
      },
      {
        row: 10,
        label: "10,001 distinct staged digests fail with invalid_argument naming 10000",
        digests: (c) => c.staged,
        expect: async (call) => {
          const err = await expectSdkError(call, "invalid_argument");
          expect(err.message).toContain("10000");
        },
        pinsAfter: () => [],
      },
      {
        row: 11,
        label: "10,001 copies of P1 fail with invalid_argument naming 10000",
        digests: (c) => Array.from({ length: 10_001 }, () => c.p1),
        expect: async (call) => {
          const err = await expectSdkError(call, "invalid_argument");
          expect(err.message).toContain("10000");
        },
        pinsAfter: () => [],
      },
    ];
    for (const r of ac5) {
      it(`BFS-15 AC5.${r.row}: ${r.label}`, async () => {
        const id = uid();
        const kernos = await openFs("databaseUrl", `kernos-${id}`);
        const p1 = await commitBlob(kernos, "src/p1.bin", randomBytes(1024));
        const p2 = await commitBlob(kernos, "src/p2.bin", randomBytes(1024));
        const [z1, z2] = [randomDigest(), randomDigest()].sort() as [string, string];
        const claimed = await commitBlob(kernos, "src/g.bin", randomBytes(1024));
        if (r.row === 4 || r.row === 5) {
          await q(
            `UPDATE fs_blobs SET gc_locked_until = now() + ($2 || ' seconds')::interval WHERE sha256 = $1`,
            [claimed, r.row === 4 ? "60" : "-1"],
          );
        }
        const staged =
          r.row === 9 || r.row === 10 ? await seedStagedInline(kernos.workspaceId, 10_001) : [];
        const ctx: Ac5Ctx = { p1, p2, z1, z2, claimed, staged };
        const scope = `braingit:kernos-repo-${id}`;
        await r.expect(kernos.pinBlobs(r.scope ?? scope, r.digests(ctx)), ctx);
        expect(await scopePins(r.scope ?? scope)).toEqual(r.pinsAfter(ctx));
        const written = await q("SELECT 1 FROM fs_blob_pins WHERE sha256 = ANY($1)", [
          [p1, p2, z1, z2, claimed],
        ]);
        expect(written).toHaveLength(r.pinsAfter(ctx).filter((s) => s === p1 || s === p2).length);
      });
    }
  });

  describe("R4 Pinning again changes nothing", () => {
    const ac6: Array<[number, StoreKind, "p1" | "p1p1p2" | "empty", number, number]> = [
      [1, "databaseUrl", "p1", 0, 1],
      [2, "databaseUrl", "p1p1p2", 1, 1],
      [3, "databaseUrl", "empty", 0, 0],
      [4, "dbAdapter", "p1p1p2", 1, 1],
    ];
    for (const [row, kind, digests, pinned, again] of ac6) {
      it(`BFS-15 AC6.${row}: ${kind} ${digests} returns pinned ${pinned}, alreadyPinned ${again}`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const scope = `braingit:kernos-repo-${id}`;
        const p1 = await commitBlob(kernos, "src/p1.bin", randomBytes(1024));
        const p2 = await commitBlob(kernos, "src/p2.bin", randomBytes(1024));
        await kernos.pinBlobs(scope, [p1]);
        const [first] = await kernos.listPinnedBlobs(scope);
        const t = first?.createdAt;
        const rcBefore = await refCount(p1);
        const list = digests === "p1" ? [p1] : digests === "p1p1p2" ? [p1, p1, p2] : [];
        expect(await kernos.pinBlobs(scope, list)).toEqual({ pinned, alreadyPinned: again });
        const after = (await kernos.listPinnedBlobs(scope)).find((p) => p.sha256 === p1);
        expect(after?.createdAt).toBe(t);
        expect(await refCount(p1)).toBe(rcBefore);
      });
    }

    it("dbAdapter pinBlobs of an empty list returns pinned 0, alreadyPinned 0 and writes nothing", async () => {
      const id = uid();
      const kernos = await openFs("dbAdapter", `kernos-${id}`);
      const scope = `braingit:kernos-repo-${id}`;
      const p1 = await commitBlob(kernos, "src/p1.bin", randomBytes(1024));
      await kernos.pinBlobs(scope, [p1]);
      const rcBefore = await refCount(p1);
      expect(await kernos.pinBlobs(scope, [])).toEqual({ pinned: 0, alreadyPinned: 0 });
      expect(await scopePins(scope)).toEqual([p1]);
      expect(await refCount(p1)).toBe(rcBefore);
    });
  });

  describe("J2 Release shared blobs", () => {
    type Ac7Row = {
      row: number;
      kind: StoreKind;
      label: string;
      setup: "a" | "a+b" | "a+2" | "b" | "a+10000";
      release: (fs: BrainFs, ctx: { a: string; x: string }) => Promise<unknown>;
      removed: number | "invalid_argument";
      listsX: boolean;
    };
    const ac7: Ac7Row[] = [
      {
        row: 1,
        kind: "databaseUrl",
        label: "unpinBlobs(a, [X]) returns 1, gc lists X",
        setup: "a",
        release: (fs, c) => fs.unpinBlobs(c.a, [c.x]),
        removed: 1,
        listsX: true,
      },
      {
        row: 2,
        kind: "dbAdapter",
        label: "unpinBlobs(a, [X]) returns 1, gc lists X",
        setup: "a",
        release: (fs, c) => fs.unpinBlobs(c.a, [c.x]),
        removed: 1,
        listsX: true,
      },
      {
        row: 3,
        kind: "databaseUrl",
        label: "a and b pin X, unpinBlobs(a, [X]) returns 1, gc keeps X",
        setup: "a+b",
        release: (fs, c) => fs.unpinBlobs(c.a, [c.x]),
        removed: 1,
        listsX: false,
      },
      {
        row: 4,
        kind: "databaseUrl",
        label: "unpinScope(a) returns 3 and gc lists all 3",
        setup: "a+2",
        release: (fs, c) => fs.unpinScope(c.a),
        removed: 3,
        listsX: true,
      },
      {
        row: 5,
        kind: "databaseUrl",
        label: "b pins X, unpinBlobs(a, [X]) returns 0",
        setup: "b",
        release: (fs, c) => fs.unpinBlobs(c.a, [c.x]),
        removed: 0,
        listsX: false,
      },
      {
        row: 6,
        kind: "databaseUrl",
        label: "unpinScope(braingit:empty) returns 0",
        setup: "a",
        release: (fs) => fs.unpinScope(`braingit:empty-${uid()}`),
        removed: 0,
        listsX: false,
      },
      {
        row: 7,
        kind: "databaseUrl",
        label: "unpinBlobs(a, [X, X]) returns 1",
        setup: "a",
        release: (fs, c) => fs.unpinBlobs(c.a, [c.x, c.x]),
        removed: 1,
        listsX: true,
      },
      {
        row: 8,
        kind: "databaseUrl",
        label: "unpinBlobs(a, []) returns 0",
        setup: "a",
        release: (fs, c) => fs.unpinBlobs(c.a, []),
        removed: 0,
        listsX: false,
      },
      {
        row: 9,
        kind: "databaseUrl",
        label: 'unpinBlobs(a, ["ABC"]) fails with invalid_argument',
        setup: "a",
        release: (fs, c) => fs.unpinBlobs(c.a, ["ABC"]),
        removed: "invalid_argument",
        listsX: false,
      },
      {
        row: 10,
        kind: "databaseUrl",
        label: 'unpinBlobs(" ", [X]) fails with invalid_argument',
        setup: "a",
        release: (fs, c) => fs.unpinBlobs(" ", [c.x]),
        removed: "invalid_argument",
        listsX: false,
      },
      {
        row: 11,
        kind: "databaseUrl",
        label: "unpinScope(a) of 10,001 pins returns 10001",
        setup: "a+10000",
        release: (fs, c) => fs.unpinScope(c.a),
        removed: 10_001,
        listsX: true,
      },
    ];
    for (const r of ac7) {
      it(`BFS-15 AC7.${r.row}: ${r.kind} ${r.label}`, async () => {
        const id = uid();
        const kernos = await openFs(r.kind, `kernos-${id}`);
        const rival = await openFs(r.kind, `rival-${id}`);
        const a = `braingit:a-${id}`;
        const b = `braingit:b-${id}`;
        const x = await commitBlob(kernos, "src/a.bin", randomBytes(OBJECT_SIZE));
        const others: string[] = [];
        if (r.setup === "a" || r.setup === "a+b" || r.setup === "a+2" || r.setup === "a+10000") {
          await kernos.pinBlobs(a, [x]);
        }
        if (r.setup === "a+b" || r.setup === "b") {
          await kernos.pinBlobs(b, [x]);
        }
        if (r.setup === "a+2") {
          others.push(await commitBlob(kernos, "src/o1.bin", randomBytes(1024)));
          others.push(await commitBlob(kernos, "src/o2.bin", randomBytes(OBJECT_SIZE)));
          await kernos.pinBlobs(a, others);
        }
        if (r.setup === "a+10000") {
          await kernos.pinBlobs(a, await seedStagedInline(kernos.workspaceId, 10_000));
        }
        const key = (await blobRow(x))?.storage_key ?? "";
        await deleteWorkspaceRow(kernos.workspaceId);

        if (r.removed === "invalid_argument") {
          await expectSdkError(r.release(rival, { a, x }), "invalid_argument");
        } else {
          expect(await r.release(rival, { a, x })).toEqual({ unpinned: r.removed });
        }
        const gc = await rival.gcBlobs({ retainCommits: 0 });
        if (r.listsX) {
          expect(gc.deletedBlobs).toContain(x);
          for (const o of others) {
            expect(gc.deletedBlobs).toContain(o);
          }
          if (r.row <= 2) {
            expect(objectStore.objects.has(key)).toBe(false);
          }
        } else {
          expect(gc.deletedBlobs).not.toContain(x);
        }
        if (r.row === 3) {
          expect(await refCount(x)).toBe(1);
        }
      });
    }
  });

  describe("J3 Read a scope's pins", () => {
    type Ac9Row = [
      number,
      StoreKind,
      string,
      Record<string, unknown> | "after:D2" | "after:D3",
      string,
    ];
    const ac9: Ac9Row[] = [
      [1, "databaseUrl", "a", {}, "D1, D2, D3 with their byte sizes"],
      [2, "databaseUrl", "a", { limit: 2 }, "D1, D2"],
      [3, "databaseUrl", "a", "after:D2", "D3"],
      [4, "databaseUrl", "a", "after:D3", "an empty list"],
      [5, "databaseUrl", "none", {}, "an empty list"],
      [6, "dbAdapter", "a", { limit: 2 }, "D1, D2"],
      [7, "databaseUrl", "a", { limit: 0 }, "invalid_argument"],
      [8, "databaseUrl", "a", { limit: -1 }, "invalid_argument"],
      [9, "databaseUrl", "a", { limit: 1.5 }, "invalid_argument"],
      [10, "databaseUrl", "a", { limit: 10_001 }, "invalid_argument"],
      [11, "databaseUrl", "a", { after: "zz" }, "invalid_argument"],
      [12, "databaseUrl", " ", {}, "invalid_argument"],
    ];
    for (const [row, kind, scopeKey, options, result] of ac9) {
      it(`BFS-15 AC9.${row}: ${kind} listPinnedBlobs(${scopeKey}, ${JSON.stringify(options)}) returns ${result}`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const sizes = [100, 200, 300, 400];
        const shas: string[] = [];
        for (const [i, size] of sizes.entries()) {
          shas.push(await commitBlob(kernos, `src/d${i}.bin`, randomBytes(size)));
        }
        const sizeOf = new Map(shas.map((s, i) => [s, sizes[i]]));
        const d4 = shas.pop() as string;
        const [d1, d2, d3] = [...shas].sort() as [string, string, string];
        const a = `braingit:a-${id}`;
        await kernos.pinBlobs(a, [d1, d2, d3]);
        await kernos.pinBlobs(`braingit:b-${id}`, [d4]);
        const scope = scopeKey === "a" ? a : scopeKey === "none" ? `braingit:none-${id}` : scopeKey;
        const opts =
          options === "after:D2" ? { after: d2 } : options === "after:D3" ? { after: d3 } : options;
        const call = kernos.listPinnedBlobs(scope, opts as { after?: string; limit?: number });
        if (result === "invalid_argument") {
          await expectSdkError(call, "invalid_argument");
          return;
        }
        const pins = await call;
        const expected =
          result === "an empty list"
            ? []
            : result === "D3"
              ? [d3]
              : result === "D1, D2"
                ? [d1, d2]
                : [d1, d2, d3];
        expect(pins.map((p) => p.sha256)).toEqual(expected);
        for (const p of pins) {
          expect(p.byteSize).toBe(sizeOf.get(p.sha256));
          expect(p.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
        }
      });
    }

    for (const kind of ["databaseUrl", "dbAdapter"] as const) {
      it(`${kind} listPinnedBlobs accepts the largest page, limit 10000`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const scope = `braingit:a-${id}`;
        const d = await commitBlob(kernos, "src/d.bin", randomBytes(64));
        await kernos.pinBlobs(scope, [d]);
        const pins = await kernos.listPinnedBlobs(scope, { limit: 10_000 });
        expect(pins.map((p) => p.sha256)).toEqual([d]);
      });
    }

    it("dbAdapter listPinnedBlobs pages with after and refuses each invalid argument", async () => {
      const id = uid();
      const kernos = await openFs("dbAdapter", `kernos-${id}`);
      const shas: string[] = [];
      for (const i of [0, 1, 2]) {
        shas.push(await commitBlob(kernos, `src/d${i}.bin`, randomBytes(100 + i)));
      }
      const [d1, d2, d3] = [...shas].sort() as [string, string, string];
      const a = `braingit:a-${id}`;
      await kernos.pinBlobs(a, [d1, d2, d3]);
      expect((await kernos.listPinnedBlobs(a, { after: d2 })).map((p) => p.sha256)).toEqual([d3]);
      expect(await kernos.listPinnedBlobs(a, { after: d3 })).toEqual([]);
      for (const opts of [
        { limit: 0 },
        { limit: -1 },
        { limit: 1.5 },
        { limit: 10_001 },
        { after: "zz" },
      ]) {
        await expectSdkError(kernos.listPinnedBlobs(a, opts), "invalid_argument");
      }
      await expectSdkError(kernos.listPinnedBlobs(" "), "invalid_argument");
    });
  });

  describe("R5 unpinScope removes the pins the scope held when the call started", () => {
    for (const kind of ["databaseUrl", "dbAdapter"] as const) {
      it(`${kind} unpinScope keeps a pin created after the call started`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const scope = `braingit:a-${id}`;
        const staged = await seedStagedInline(kernos.workspaceId, 10_002);
        await kernos.pinBlobs(scope, staged.slice(0, 10_000));
        await kernos.pinBlobs(scope, staged.slice(10_000));
        // A pin whose created_at lies after the call's start stands for one added while the
        // batches run: the call must leave it, and must still end.
        const late = staged[10_001] as string;
        await q(
          "UPDATE fs_blob_pins SET created_at = now() + interval '1 hour' WHERE scope_id = $1 AND sha256 = $2",
          [scope, late],
        );
        expect(await kernos.unpinScope(scope)).toEqual({ unpinned: 10_001 });
        expect(await scopePins(scope)).toEqual([late]);
        await expectRefFormula(late, 1);
      });
    }

    it("dbAdapter unpinScope of a scope smaller than one batch makes one call", async () => {
      const id = uid();
      const calls: string[] = [];
      const kernos = await BrainFs.open({
        workspaceId: `kernos-${id}`,
        objectStore,
        dbAdapter: poolAdapter(pool, (sql) => {
          if (sql.includes("app_unpin_scope")) calls.push(sql);
        }),
      });
      const scope = `braingit:one-call-${id}`;
      await kernos.pinBlobs(scope, await seedStagedInline(kernos.workspaceId, 3));
      expect(await kernos.unpinScope(scope)).toEqual({ unpinned: 3 });
      expect(calls).toHaveLength(1);
    });

    it("keeps a pin whose transaction started before the cutoff but committed after it", async () => {
      // The store's loop: a first app_unpin_scope call returns its cutoff, and every later
      // call passes it back. A pin transaction that began before the first call and committed
      // between the calls was not held when the call started, so the later call keeps it.
      const id = uid();
      const ws = `kernos-${id}`;
      const scope = `braingit:cutoff-${id}`;
      const [held, added] = await seedStagedInline(ws, 2);
      await q("SELECT app_pin_blobs($1, $2, $3::text[])", [ws, scope, [held]]);
      const pinner = await pool.connect();
      try {
        await pinner.query("BEGIN");
        await pinner.query("SELECT 1");
        await new Promise((r) => setTimeout(r, 20));
        const [first] = await q<{ res: { unpinned: number; before: string } }>(
          "SELECT app_unpin_scope($1, 10000, NULL) AS res",
          [scope],
        );
        expect(first?.res.unpinned).toBe(1);
        await pinner.query("SELECT app_pin_blobs($1, $2, $3::text[])", [ws, scope, [added]]);
        await pinner.query("COMMIT");
        const [second] = await q<{ res: { unpinned: number } }>(
          "SELECT app_unpin_scope($1, 10000, $2) AS res",
          [scope, first?.res.before],
        );
        expect(second?.res.unpinned).toBe(0);
        expect(await scopePins(scope)).toEqual([added]);
      } finally {
        await pinner.query("ROLLBACK");
        pinner.release();
      }
    });
  });

  describe("R7 A pin and a GC run never lose bytes between them", () => {
    for (const [row, kind] of [
      [1, "databaseUrl"],
      [2, "dbAdapter"],
    ] as const) {
      it(`BFS-15 AC10.${row}: ${kind} 200 pin and GC races leave no pin without its bytes`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const rival = await openFs(kind, `rival-${id}`);
        const gw = gatewayFor(kernos);
        const token = await tokenFor(gw, kernos.workspaceId);
        const scope = `braingit:race-${id}`;
        const outcomes: string[] = [];
        const batch = 8;
        const count = (o: string) => outcomes.filter((x) => x === o).length;
        const raceRound = async (): Promise<void> => {
          const round: string[] = [];
          for (let i = 0; i < batch; i += 1) {
            round.push(await putBlob(gw, token, randomBytes(OBJECT_SIZE)));
          }
          // A pin needs a live staging authorization and a GC claim needs none, so a blob is
          // both pinnable and claimable only at the instant its window ends. Each blob of the
          // round gets a window that ends 4 to 32 ms from now, about the time a pin takes, so
          // the pins and GC claims race across those instants. The claim-refusal order alone is
          // proven step by step in the tests below. The blob's own window has passed, and the staging row is
          // old, so only the live authorization keeps a blob from the GC claim.
          await q(
            "UPDATE fs_blobs SET pending_until = now() - interval '16 minutes' WHERE sha256 = ANY($1)",
            [round],
          );
          await q(
            `UPDATE fs_workspace_blobs wb
             SET staged_at = now() - interval '16 minutes',
                 pending_until = now() + make_interval(secs => 0.004 * array_position($2::text[], wb.sha256))
             WHERE wb.workspace_id = $1 AND wb.sha256 = ANY($2)`,
            [kernos.workspaceId, round],
          );
          await Promise.all(
            round.flatMap((sha) => [
              kernos.pinBlobs(scope, [sha]).then(
                () => outcomes.push("pinned"),
                (err: unknown) =>
                  outcomes.push(err instanceof BrainFsSdkError ? err.code : String(err)),
              ),
              rival.gcBlobs({ retainCommits: 0 }),
            ]),
          );
        };
        for (let i = 0; i < 200; i += batch) {
          await raceRound();
        }
        // The race must happen: some pins win and some lose to a GC claim. A run where one
        // outcome has not occurred yet races up to 400 more blobs, so timing alone does not
        // fail the test; 0 of 600 means no race happened.
        for (
          let extra = 0;
          extra < 400 && (count("pinned") === 0 || count("blob_not_found") === 0);
          extra += batch
        ) {
          await raceRound();
        }
        expect(outcomes.length).toBeGreaterThanOrEqual(200);
        expect(count("pinned")).toBeGreaterThan(0);
        expect(count("blob_not_found")).toBeGreaterThan(0);
        for (const o of outcomes) {
          expect(["pinned", "blob_not_found"]).toContain(o);
        }
        const pinned = await scopePins(scope);
        for (const sha of pinned) {
          const row = await blobRow(sha);
          expect(row, `pinned ${sha} has a row`).not.toBeNull();
          expect(await refCount(sha)).toBeGreaterThanOrEqual(1);
          expect(objectStore.objects.has(row?.storage_key ?? "")).toBe(true);
        }
        const orphans = await q(
          "SELECT p.sha256 FROM fs_blob_pins p LEFT JOIN fs_blobs b ON b.sha256 = p.sha256 WHERE b.sha256 IS NULL",
        );
        expect(orphans).toHaveLength(0);
      });
    }

    // A pin reads its staging window at its transaction's start time, and GC claims a blob only
    // after the window ends. A pin that began inside the window and reaches the blob row after a
    // GC claim must refuse the digest: there the claim refuses it, not the window (R7).
    for (const kind of ["databaseUrl", "dbAdapter"] as const) {
      for (const claim of ["held", "deleted"] as const) {
        it(`${kind} a pin that began inside its window refuses a blob a GC claim ${claim === "held" ? "holds" : "deleted"}`, async () => {
          const id = uid();
          const ws = `kernos-${id}`;
          const rival = await openFs(kind, `rival-${id}`);
          const scope = `braingit:claim-${id}`;
          const [x] = (await seedStagedInline(ws, 1)) as [string];
          await q(
            "UPDATE fs_blobs SET pending_until = now() - interval '16 minutes' WHERE sha256 = $1",
            [x],
          );
          await q(
            `UPDATE fs_workspace_blobs
             SET staged_at = now() - interval '16 minutes',
                 pending_until = now() + interval '300 milliseconds'
             WHERE workspace_id = $1 AND sha256 = $2`,
            [ws, x],
          );
          const liveAtStart = `SELECT EXISTS (
            SELECT 1 FROM fs_workspace_blobs wb
            WHERE wb.workspace_id = $1 AND wb.sha256 = $2 AND wb.pending_until > now()
          ) AS live`;
          const pinner = await pool.connect();
          try {
            await pinner.query("BEGIN");
            expect((await pinner.query(liveAtStart, [ws, x])).rows[0]).toEqual({ live: true });
            await new Promise((r) => setTimeout(r, 400));
            if (claim === "held") {
              // The state of a GC run between its claim and its delete.
              await q(
                "UPDATE fs_blobs SET gc_locked_until = now() + interval '60 seconds' WHERE sha256 = $1",
                [x],
              );
            } else {
              await rival.gcBlobs({ retainCommits: 0 });
              expect(await blobRow(x)).toBeNull();
            }
            if (claim === "held") {
              // The window is still live for the pin's transaction; only the claim refuses x.
              expect((await pinner.query(liveAtStart, [ws, x])).rows[0]).toEqual({ live: true });
            }
            const res = await pinner.query("SELECT app_pin_blobs($1, $2, $3::text[]) AS r", [
              ws,
              scope,
              [x],
            ]);
            expect((res.rows[0] as { r: unknown }).r).toMatchObject({
              ok: false,
              code: "blob_not_found",
              sha256s: [x],
            });
            await pinner.query("COMMIT");
          } finally {
            await pinner.query("ROLLBACK");
            pinner.release();
          }
          expect(await scopePins(scope)).toEqual([]);
        });
      }
    }
  });

  describe("R9 A pin neither reveals nor grants a blob outside its scope", () => {
    const rows = [
      [1, "an unrestricted rival handle calls pinBlobs(probe:1, [H]): blob_not_found [H]"],
      [2, "an unrestricted rival handle calls inspectBlob(H): null"],
      [3, "an unrestricted rival handle commits steal.bin with digest H: not_found"],
      [4, 'a kernos handle with readRoots ["/public"] calls pinBlobs: invalid_argument'],
      [5, "an unrestricted kernos handle pins H into braingit:kernos-repo-2: pinned 1"],
      [6, "an unrestricted rival handle after kernos is deleted: pinned 0, alreadyPinned 1"],
    ] as const;
    for (const [row, label] of rows) {
      it(`BFS-15 AC12.${row}: ${label}`, async () => {
        const id = uid();
        const kernos = await openFs("databaseUrl", `kernos-${id}`);
        const rival = await openFs("databaseUrl", `rival-${id}`);
        const repo = `braingit:kernos-repo-${id}`;
        const secret = randomBytes(1679);
        const h = await commitBlob(kernos, "/private/secret.key", secret);
        await kernos.pinBlobs(repo, [h]);
        if (row === 1) {
          await expectSdkError(rival.pinBlobs(`probe:1-${id}`, [h]), "blob_not_found", [h]);
        } else if (row === 2) {
          expect(await rival.inspectBlob(h)).toBeNull();
        } else if (row === 3) {
          const gw = gatewayFor(kernos, [rival]);
          const res = await commitByDigest(gw, await tokenFor(gw, rival.workspaceId), [
            { path: "steal.bin", sha256: h, byteSize: 1679 },
          ]);
          expect(res.status).toBe(404);
          expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
        } else if (row === 4) {
          const scoped = await openFs("databaseUrl", kernos.workspaceId, {
            readRoots: ["/public"],
          });
          await expectSdkError(scoped.pinBlobs(`probe:1-${id}`, [h]), "invalid_argument");
        } else if (row === 5) {
          expect(await kernos.pinBlobs(`${repo}-2`, [h])).toEqual({ pinned: 1, alreadyPinned: 0 });
        } else {
          await deleteWorkspaceRow(kernos.workspaceId);
          expect(await rival.pinBlobs(repo, [h])).toEqual({ pinned: 0, alreadyPinned: 1 });
        }
      });
    }

    it("BFS-15 AC13: A rival gateway token cannot read a pinned blob", async () => {
      const id = uid();
      const kernos = await openFs("databaseUrl", `kernos-${id}`);
      const rival = await openFs("databaseUrl", `rival-${id}`);
      const x = await commitBlob(kernos, "src/a.bin", randomBytes(1024));
      await kernos.pinBlobs(`braingit:kernos-repo-${id}`, [x]);
      const gw = gatewayFor(kernos, [rival]);
      const token = await tokenFor(gw, rival.workspaceId, ["/"]);
      const res = await gw(
        new Request(`http://gw.local/v1/blobs/${x}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(res.status).toBe(404);
    });

    it('a rival token with readRoots ["/src"] gets 404 for a digest another workspace pins', async () => {
      const id = uid();
      const kernos = await openFs("databaseUrl", `kernos-${id}`);
      const rival = await openFs("databaseUrl", `rival-${id}`);
      const x = await commitBlob(kernos, "src/a.bin", randomBytes(1024));
      await kernos.pinBlobs(`braingit:kernos-repo-${id}`, [x]);
      const gw = gatewayFor(kernos, [rival]);
      const token = await tokenFor(gw, rival.workspaceId, ["/src"]);
      const res = await gw(
        new Request(`http://gw.local/v1/blobs/${x}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
    });

    it('a token with readRoots ["/src"] keeps 403 for its own staged blob that no file names', async () => {
      const id = uid();
      const kernos = await openFs("databaseUrl", `kernos-${id}`);
      const gw = gatewayFor(kernos);
      const writer = await tokenFor(gw, kernos.workspaceId);
      const y = await putBlob(gw, writer, randomBytes(1024));
      const reader = await tokenFor(gw, kernos.workspaceId, ["/src"]);
      const res = await gw(
        new Request(`http://gw.local/v1/blobs/${y}`, {
          headers: { Authorization: `Bearer ${reader}` },
        }),
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "outside_read_roots",
      );
    });
  });

  describe("R9 A pin needs a live staging authorization, not a cleared one", () => {
    for (const kind of ["databaseUrl", "dbAdapter"] as const) {
      it(`${kind} refuses a pin through a staging row a commit cleared`, async () => {
        // The workspace staged X, committed it (pending_until set to NULL), pinned it, then
        // lost the file and its history. Only the cleared staging row still names X, so the
        // workspace may not read X and may not pin it into another scope (R9).
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const gw = gatewayFor(kernos);
        const token = await tokenFor(gw, kernos.workspaceId);
        const bytes = randomBytes(1_000);
        const x = await putBlob(gw, token, bytes);
        const res = await commitByDigest(gw, token, [
          { path: "src/secret.bin", sha256: x, byteSize: bytes.length },
        ]);
        expect(res.status, await res.clone().text()).toBe(200);
        await kernos.pinBlobs(`braingit:archive-${id}`, [x]);
        await deleteFiles(kernos, ["/src/secret.bin"]);
        await kernos.gcBlobs({ retainCommits: 0 });
        expect(
          await q(
            "SELECT pending_until FROM fs_workspace_blobs WHERE workspace_id = $1 AND sha256 = $2",
            [kernos.workspaceId, x],
          ),
        ).toEqual([{ pending_until: null }]);
        await expectSdkError(kernos.pinBlobs(`braingit:exfil-${id}`, [x]), "blob_not_found", [x]);
        expect(await scopePins(`braingit:exfil-${id}`)).toEqual([]);
      });

      it(`${kind} refuses a scope id that holds a NUL character with invalid_argument`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const [sha] = await seedStagedInline(kernos.workspaceId, 1);
        await expectSdkError(
          kernos.pinBlobs(`braingit:${id}\u0000x`, [sha as string]),
          "invalid_argument",
        );
      });
    }
  });

  describe("R12 Commits keep Compare-And-Set, quota and speed", () => {
    const rows = [
      [1, "a turn writes src/a.txt with expected_hash H0: cas_conflict"],
      [2, "a turn writes a 4096-byte src/b.txt: quota_exceeded"],
      [3, "the host pins 5 more staged blobs: used_bytes unchanged"],
    ] as const;
    for (const [row, label] of rows) {
      it(`BFS-15 AC18.${row}: ${label}`, async () => {
        const id = uid();
        const kernos = await openFs("databaseUrl", `kernos-${id}`, { maxBytes: 2048 });
        const scope = `braingit:kernos-repo-${id}`;
        const h1 = await commitBlob(kernos, "src/a.txt", randomBytes(100));
        await kernos.pinBlobs(scope, [h1]);
        if (row === 1) {
          const turn = kernos.beginTurn({ sessionId: "s-cas", turnId: `t-${id}` });
          await expectSdkError(
            (async () => {
              await turn.writeFile("src/a.txt", "stale write", { expectedHash: sha256Hex("H0") });
              await turn.commit("stale");
            })(),
            "cas_conflict",
          );
        } else if (row === 2) {
          const turn = kernos.beginTurn({ sessionId: "s-quota", turnId: `t-${id}` });
          await expectSdkError(
            (async () => {
              await turn.writeFile("src/b.txt", randomBytes(4096));
              await turn.commit("too big");
            })(),
            "quota_exceeded",
          );
        } else {
          const before = (await kernos.stat()).usedBytes;
          await kernos.pinBlobs(scope, await seedStagedInline(kernos.workspaceId, 5));
          expect((await kernos.stat()).usedBytes).toBe(before);
        }
      });
    }
  });

  describe("R14 and R15 Stage and read pinned blobs by scope", () => {
    for (const [row, kind] of [
      [1, "databaseUrl"],
      [2, "dbAdapter"],
    ] as const) {
      it(`BFS-15 AC26.${row}: ${kind} a new workspace restores pinned files with no byte copy`, async () => {
        const id = uid();
        const ws1 = await openFs(kind, `ws_1-${id}`);
        const scope = `braingit:t1:repo1-${id}`;
        const bigBytes = randomBytes(BIG_SIZE);
        const smallBytes = randomBytes(1024);
        const b = sha256Hex(bigBytes);
        const a = sha256Hex(smallBytes);
        await commitFiles(ws1, { "src/big.bin": bigBytes, "src/a.txt": smallBytes });
        await ws1.pinBlobs(scope, [a, b]);
        await deleteWorkspaceRow(ws1.workspaceId);
        objectStore.resetCounts();

        const ws2 = await openFs(kind, `ws_2-${id}`);
        expect(await ws2.stagePinnedBlobs(scope, [b, a])).toEqual({ staged: 2 });
        const gw = gatewayFor(ws2);
        const res = await commitByDigest(gw, await tokenFor(gw, ws2.workspaceId), [
          { path: "src/big.bin", sha256: b, byteSize: BIG_SIZE },
          { path: "src/a.txt", sha256: a, byteSize: 1024 },
        ]);
        expect(res.status, await res.clone().text()).toBe(200);
        const paths = (await ws2.listFiles()).map((f) => f.path).sort();
        expect(paths).toEqual(expect.arrayContaining(["src/a.txt", "src/big.bin"]));
        for (const sha of [a, b]) {
          const rows = await q("SELECT 1 FROM fs_blobs WHERE sha256 = $1", [sha]);
          expect(rows).toHaveLength(1);
        }
        expect({ puts: objectStore.puts, gets: objectStore.gets }).toEqual({ puts: 0, gets: 0 });
      });
    }

    type Ac27Ctx = { a: string; b: string; c: string; z: string };
    const ac27: Array<{
      row: number;
      label: string;
      restricted?: boolean;
      scope?: (t1: string, t2: string) => string;
      digests: (c: Ac27Ctx) => string[];
      claimB?: boolean;
      result:
        | { staged: number }
        | { code: "invalid_argument" }
        | { notFound: (c: Ac27Ctx) => string[] };
    }> = [
      {
        row: 1,
        label: "[A, B] returns staged 2",
        digests: (c) => [c.a, c.b],
        result: { staged: 2 },
      },
      { row: 2, label: "[] returns staged 0", digests: () => [], result: { staged: 0 } },
      {
        row: 3,
        label: "[A, C] fails with blob_not_found [C]",
        digests: (c) => [c.a, c.c],
        result: { notFound: (c) => [c.c] },
      },
      {
        row: 4,
        label: "[Z, A] fails with blob_not_found [Z]",
        digests: (c) => [c.z, c.a],
        result: { notFound: (c) => [c.z] },
      },
      {
        row: 5,
        label: "[A, B with an active GC claim] fails with blob_not_found [B]",
        digests: (c) => [c.a, c.b],
        claimB: true,
        result: { notFound: (c) => [c.b] },
      },
      {
        row: 6,
        label: "scope t2 with [A] fails with blob_not_found [A]",
        scope: (_t1, t2) => t2,
        digests: (c) => [c.a],
        result: { notFound: (c) => [c.a] },
      },
      {
        row: 7,
        label: 'a handle with readRoots ["/src"] fails with invalid_argument',
        restricted: true,
        digests: (c) => [c.a],
        result: { code: "invalid_argument" },
      },
      {
        row: 8,
        label: 'scope " " fails with invalid_argument',
        scope: () => " ",
        digests: (c) => [c.a],
        result: { code: "invalid_argument" },
      },
      {
        row: 9,
        label: '[A, "ABC"] fails with invalid_argument',
        digests: (c) => [c.a, "ABC"],
        result: { code: "invalid_argument" },
      },
      {
        row: 10,
        label: "10,001 copies of A fail with invalid_argument",
        digests: (c) => Array.from({ length: 10_001 }, () => c.a),
        result: { code: "invalid_argument" },
      },
    ];
    for (const r of ac27) {
      it(`BFS-15 AC27.${r.row}: stagePinnedBlobs ${r.label}`, async () => {
        const id = uid();
        const ws1 = await openFs("databaseUrl", `ws_1-${id}`);
        const t1 = `braingit:t1:repo1-${id}`;
        const t2 = `braingit:t2:repo9-${id}`;
        const a = await commitBlob(ws1, "src/a.txt", randomBytes(1024));
        const b = await commitBlob(ws1, "src/b.bin", randomBytes(OBJECT_SIZE));
        const c = await commitBlob(ws1, "src/c.txt", randomBytes(512));
        await ws1.pinBlobs(t1, [a, b]);
        await ws1.pinBlobs(t2, [c]);
        if (r.claimB) {
          await q(
            "UPDATE fs_blobs SET gc_locked_until = now() + interval '60 seconds' WHERE sha256 = $1",
            [b],
          );
        }
        const ctx: Ac27Ctx = { a, b, c, z: randomDigest() };
        const ws2Id = `ws_2-${id}`;
        const ws2 = await openFs("databaseUrl", ws2Id, r.restricted ? { readRoots: ["/src"] } : {});
        const call = ws2.stagePinnedBlobs(r.scope ? r.scope(t1, t2) : t1, r.digests(ctx));
        if ("staged" in r.result) {
          expect(await call).toEqual({ staged: r.result.staged });
        } else if ("code" in r.result) {
          await expectSdkError(call, r.result.code);
        } else {
          await expectSdkError(call, "blob_not_found", r.result.notFound(ctx));
        }
        const staged = await q<{ sha256: string }>(
          "SELECT sha256 FROM fs_workspace_blobs WHERE workspace_id = $1 ORDER BY sha256",
          [ws2Id],
        );
        const expected = "staged" in r.result && r.result.staged === 2 ? [a, b].sort() : [];
        expect(staged.map((s) => s.sha256)).toEqual(expected);
      });
    }

    for (const [row, kind] of [
      [1, "databaseUrl"],
      [2, "dbAdapter"],
    ] as const) {
      it(`BFS-15 AC28.${row}: ${kind} a staged pinned blob survives its unpin until the window ends`, async () => {
        const id = uid();
        const ws1 = await openFs(kind, `ws_1-${id}`);
        const ws2 = await openFs(kind, `ws_2-${id}`);
        const rival = await openFs(kind, `rival-${id}`);
        const scope = `braingit:t1:repo1-${id}`;
        const b = await commitBlob(ws1, "src/b.bin", randomBytes(OBJECT_SIZE));
        await ws1.pinBlobs(scope, [b]);
        await deleteFiles(ws1, ["src/b.bin"]);
        await ws1.gcBlobs({ retainCommits: 0 });
        expect(await refCount(b)).toBe(1);

        expect(await ws2.stagePinnedBlobs(scope, [b])).toEqual({ staged: 1 });
        expect(await ws2.unpinScope(scope)).toEqual({ unpinned: 1 });
        const g1 = await rival.gcBlobs({ retainCommits: 0 });
        const g2 = await ws2.gcBlobs({ retainCommits: 0 });
        const pendingUntil = (await blobRow(b))?.pending_until;
        expect(pendingUntil).not.toBeNull();
        expect((pendingUntil as Date).getTime()).toBeGreaterThanOrEqual(Date.now() + 14 * 60_000);
        expect(g1.deletedBlobs).not.toContain(b);
        expect(g2.deletedBlobs).not.toContain(b);

        await pastWindow([b]);
        expect((await ws2.gcBlobs({ retainCommits: 0 })).deletedBlobs).toContain(b);
      });
    }

    it("BFS-15 AC29: A staged pinned blob counts toward quota only when committed", async () => {
      const id = uid();
      const ws1 = await openFs("databaseUrl", `ws_1-${id}`);
      const scope = `braingit:t1:repo1-${id}`;
      const b = await commitBlob(ws1, "src/big.bin", randomBytes(BIG_SIZE));
      await ws1.pinBlobs(scope, [b]);
      const ws2 = await openFs("databaseUrl", `ws_2-${id}`, { maxBytes: 1_048_576 });
      expect(await ws2.stagePinnedBlobs(scope, [b])).toEqual({ staged: 1 });
      expect((await ws2.stat()).usedBytes).toBe(0);
      const gw = gatewayFor(ws2);
      const res = await commitByDigest(gw, await tokenFor(gw, ws2.workspaceId), [
        { path: "src/big.bin", sha256: b, byteSize: BIG_SIZE },
      ]);
      const body = (await res.json()) as { error?: { code: string } };
      expect(body.error?.code).toBe("quota_exceeded");
      expect((await ws2.stat()).usedBytes).toBe(0);
    });

    const ac31: Array<[number, StoreKind, number]> = [
      [1, "databaseUrl", 1024],
      [2, "databaseUrl", BIG_SIZE],
      [3, "dbAdapter", 1024],
      [4, "dbAdapter", BIG_SIZE],
    ];
    for (const [row, kind, size] of ac31) {
      it(`BFS-15 AC31.${row}: ${kind} reads a ${size}-byte pinned blob after the writing workspace is gone`, async () => {
        const id = uid();
        const ws1 = await openFs(kind, `ws_1-${id}`);
        const scope = `braingit:t1:repo1-${id}`;
        const bytes = randomBytes(size);
        const x = await commitBlob(ws1, "src/f.bin", bytes);
        await ws1.pinBlobs(scope, [x]);
        await deleteWorkspaceRow(ws1.workspaceId);
        const ws2 = await openFs(kind, `ws_2-${id}`);
        const read = await ws2.readPinnedBlob(scope, x);
        expect(read.length).toBe(size);
        expect(Buffer.from(read).equals(bytes)).toBe(true);
      });
    }

    const ac32: Array<{
      row: number;
      label: string;
      setup?: "claim" | "drop-object";
      restricted?: boolean;
      scope: "t1" | "t2" | "\t";
      digest: "x" | "absent" | "ABC";
      code: "blob_not_found" | "invalid_argument";
    }> = [
      {
        row: 1,
        label: "scope t2 and X fails with blob_not_found [X]",
        scope: "t2",
        digest: "x",
        code: "blob_not_found",
      },
      {
        row: 2,
        label: "a digest fs_blobs does not hold fails with blob_not_found",
        scope: "t1",
        digest: "absent",
        code: "blob_not_found",
      },
      {
        row: 3,
        label: "X with an active GC claim fails with blob_not_found [X]",
        setup: "claim",
        scope: "t1",
        digest: "x",
        code: "blob_not_found",
      },
      {
        row: 4,
        label: "X after its object was deleted fails with blob_not_found [X]",
        setup: "drop-object",
        scope: "t1",
        digest: "x",
        code: "blob_not_found",
      },
      {
        row: 5,
        label: 'a handle with readRoots ["/src"] fails with invalid_argument',
        restricted: true,
        scope: "t1",
        digest: "x",
        code: "invalid_argument",
      },
      {
        row: 6,
        label: '"ABC" fails with invalid_argument',
        scope: "t1",
        digest: "ABC",
        code: "invalid_argument",
      },
      {
        row: 7,
        label: 'scope "\\t" fails with invalid_argument',
        scope: "\t",
        digest: "x",
        code: "invalid_argument",
      },
    ];
    for (const r of ac32) {
      it(`BFS-15 AC32.${r.row}: readPinnedBlob ${r.label}`, async () => {
        const id = uid();
        const ws1 = await openFs("databaseUrl", `ws_1-${id}`);
        const t1 = `braingit:t1:repo1-${id}`;
        const t2 = `braingit:t2:repo9-${id}`;
        const x = await commitBlob(ws1, "src/x.bin", randomBytes(OBJECT_SIZE));
        const y = await commitBlob(ws1, "src/y.bin", randomBytes(1024));
        await ws1.pinBlobs(t1, [x]);
        await ws1.pinBlobs(t2, [y]);
        if (r.setup === "claim") {
          await q(
            "UPDATE fs_blobs SET gc_locked_until = now() + interval '60 seconds' WHERE sha256 = $1",
            [x],
          );
        } else if (r.setup === "drop-object") {
          objectStore.delete((await blobRow(x))?.storage_key ?? "");
        }
        const rival = await openFs(
          "databaseUrl",
          `rival-${id}`,
          r.restricted ? { readRoots: ["/src"] } : {},
        );
        const scope = r.scope === "t1" ? t1 : r.scope === "t2" ? t2 : r.scope;
        const digest = r.digest === "x" ? x : r.digest === "absent" ? randomDigest() : "ABC";
        const call = rival.readPinnedBlob(scope, digest);
        if (r.code === "blob_not_found") {
          await expectSdkError(call, "blob_not_found", [digest]);
        } else {
          await expectSdkError(call, "invalid_argument");
        }
      });
    }
  });

  describe("R8 Concurrent pins, unpins, commits and GC do not deadlock", () => {
    for (const [row, kind] of [
      [1, "databaseUrl"],
      [2, "dbAdapter"],
    ] as const) {
      it(`BFS-15 AC11.${row}: ${kind} 8 workers by 25 rounds finish without SQLSTATE 40P01`, async () => {
        const id = uid();
        const kernos = await openFs(kind, `kernos-${id}`);
        const rival = await openFs(kind, `rival-${id}`);
        const blobs = Array.from({ length: 50 }, () => randomBytes(512));
        const shared = blobs.map((b) => sha256Hex(b));
        const base = Object.fromEntries(blobs.map((b, i) => [`base/${i}.bin`, b]));
        await commitFiles(kernos, base);
        await commitFiles(rival, base);
        const reversed = [...shared].sort().reverse();

        const failures: string[] = [];
        const run = async (call: Promise<unknown>): Promise<void> => {
          try {
            await call;
          } catch (err) {
            failures.push(
              err instanceof Error
                ? `${(err as BrainFsSdkError).code ?? ""} ${err.message}`
                : String(err),
            );
          }
        };
        // Every worker also pins and unpins in one shared scope, so the scope advisory lock is
        // contended across workers, not only the fs_blobs rows.
        const sharedScope = `braingit:ac11-${id}-shared`;
        const worker = async (w: number): Promise<void> => {
          const scope = `braingit:ac11-${id}-w${w}`;
          for (let r = 0; r < 25; r += 1) {
            const file = blobs[(w * 7 + r) % 50] as Buffer;
            await Promise.all([
              run(kernos.pinBlobs(scope, reversed)),
              run(rival.pinBlobs(sharedScope, reversed.slice(w, w + 20))),
              run(kernos.unpinBlobs(sharedScope, reversed.slice(30 - w, 40 - w))),
              run(commitFiles(kernos, { [`w${w}/r${r}.bin`]: file })),
              run(rival.gcBlobs({ retainCommits: 0 })),
            ]);
            await Promise.all([
              run(rival.stagePinnedBlobs(scope, reversed)),
              run(kernos.stagePinnedBlobs(scope, reversed.slice(0, 25))),
              run(commitFiles(rival, { [`w${w}/r${r}.bin`]: file })),
              run(kernos.gcBlobs({ retainCommits: 0 })),
            ]);
            await Promise.all([
              run(kernos.unpinBlobs(scope, reversed.slice(0, 10))),
              run(r > 0 ? deleteFiles(kernos, [`w${w}/r${r - 1}.bin`]) : Promise.resolve()),
              run(r > 0 ? deleteFiles(rival, [`w${w}/r${r - 1}.bin`]) : Promise.resolve()),
            ]);
            await run(rival.unpinScope(scope));
          }
        };
        await Promise.all(Array.from({ length: 8 }, (_, w) => worker(w)));

        const deadlocks = failures.filter((f) => /40P01|deadlock/i.test(f));
        expect(deadlocks, deadlocks.join("\n")).toEqual([]);
        expect(failures, failures.join("\n")).toEqual([]);
        for (const sha of shared) {
          await expectRefFormula(sha);
        }
      });
    }
  });

  describe("R10 Pins stay off the gateway and the CLI", () => {
    const ac14: Array<[number, string, string]> = [
      [1, "POST", "/v1/pins"],
      [2, "DELETE", "/v1/pins"],
      [3, "GET", "/v1/pins"],
      [4, "POST", "/v1/pins/stage"],
      [5, "GET", "/v1/pins/blob"],
    ];
    for (const [row, method, path] of ac14) {
      it(`BFS-15 AC14.${row}: the gateway answers ${method} ${path} with 404`, async () => {
        const kernos = await openFs("databaseUrl", `kernos-${uid()}`);
        const gw = gatewayFor(kernos);
        const token = await tokenFor(gw, kernos.workspaceId, ["/"]);
        const sha = randomDigest();
        const hasBody = method !== "GET";
        const res = await gw(
          new Request(`http://gw.local${path}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
            ...(hasBody
              ? { body: JSON.stringify({ scopeId: "braingit:kernos:repo", sha256s: [sha] }) }
              : {}),
          }),
        );
        expect(res.status).toBe(404);
      });
    }

    it("BFS-15 AC15: The CLI has no pin command", () => {
      const home = process.env.HOME ?? "";
      execFileSync("cargo", ["build", "-p", "brainfs-cli", "--locked"], {
        cwd: REPO_ROOT,
        stdio: "ignore",
        env: {
          ...process.env,
          PATH: `${home}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
        },
      });
      const help = execFileSync(resolve(REPO_ROOT, "target/debug/brainfs"), ["--help"], {
        encoding: "utf8",
      });
      const section = help.split("Commands:")[1]?.split("Options:")[0] ?? "";
      const commands = section
        .split("\n")
        .map((line) => line.trim().split(/\s+/)[0] ?? "")
        .filter((name) => name.length > 0);
      expect(commands).toContain("migrate");
      expect(commands.filter((name) => name.toLowerCase().includes("pin"))).toEqual([]);
    }, 900_000);
  });
});
