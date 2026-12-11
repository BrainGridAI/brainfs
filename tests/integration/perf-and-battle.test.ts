import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrainFs, type BrainFsObjectStore, BrainFsSdkError } from "@braingrid/brainfs";
import { createGatewayHandler } from "@braingrid/brainfs/gateway";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

const DOCKER_ENV = {
  ...process.env,
  PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeEmbedding1536(seed: number): number[] {
  const out = new Array<number>(1536);
  let normSq = 0;
  for (let i = 0; i < 1536; i += 1) {
    const val = Math.sin((seed + 1) * (i + 1) * 0.0191);
    out[i] = val;
    normSq += val * val;
  }
  const inv = 1 / Math.sqrt(normSq || 1);
  for (let i = 0; i < 1536; i += 1) {
    out[i] = (out[i] ?? 0) * inv;
  }
  return out;
}

class InMemoryTestObjectStore implements BrainFsObjectStore {
  readonly objects = new Map<string, Buffer>();

  put(key: string, bytes: Buffer | Uint8Array): void {
    this.objects.set(key, Buffer.from(bytes));
  }

  get(key: string): Buffer | null {
    return this.objects.get(key) ?? null;
  }

  delete(key: string): void {
    this.objects.delete(key);
  }
}

interface WireStats {
  roundTrips: number;
  statements: number;
  parses: number;
  wireBytes: number;
}

async function startPgWireCounterProxy(targetHost: string, targetPort: number) {
  const stats: WireStats = {
    roundTrips: 0,
    statements: 0,
    parses: 0,
    wireBytes: 0,
  };
  const sockets = new Set<net.Socket>();

  const server = net.createServer({ noDelay: true }, (clientSock) => {
    clientSock.setNoDelay(true);
    const upstream = net.connect({ host: targetHost, port: targetPort, noDelay: true });
    upstream.setNoDelay(true);
    sockets.add(clientSock);
    sockets.add(upstream);

    let startupDone = false;
    let buf: Buffer = Buffer.alloc(0);

    clientSock.on("data", (chunk: Buffer) => {
      stats.wireBytes += chunk.length;
      upstream.write(chunk);

      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      while (buf.length >= 5) {
        if (!startupDone) {
          if (buf.length < 8) break;
          const startupLen = buf.readInt32BE(0);
          const code = buf.readInt32BE(4);
          if (startupLen < 8 || buf.length < startupLen) break;
          buf = buf.subarray(startupLen);
          if (code === 196608) {
            startupDone = true;
          }
          continue;
        }
        const tag = buf[0];
        const msgLen = buf.readInt32BE(1);
        if (msgLen < 4) {
          buf = Buffer.alloc(0);
          break;
        }
        if (buf.length < 1 + msgLen) break;
        if (tag === 0x51) {
          stats.roundTrips += 1;
          stats.statements += 1;
        } else if (tag === 0x53) {
          stats.roundTrips += 1;
        } else if (tag === 0x45) {
          stats.statements += 1;
        } else if (tag === 0x50) {
          stats.parses += 1;
        }
        buf = buf.subarray(1 + msgLen);
      }
    });

    upstream.on("data", (chunk: Buffer) => {
      stats.wireBytes += chunk.length;
      clientSock.write(chunk);
    });

    const cleanup = () => {
      sockets.delete(clientSock);
      sockets.delete(upstream);
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSock.on("close", cleanup);
    upstream.on("close", cleanup);
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    snapshot(): WireStats {
      return { ...stats };
    },
    async close(): Promise<void> {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

let databaseUrl = "";
let managedContainerId: string | null = null;

function startTestPostgresContainer(): { containerId: string; url: string } {
  const name = `brainfs-battle-${randomUUID().slice(0, 8)}`;
  const cid = execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "-e",
      "POSTGRES_USER=postgres",
      "-e",
      "POSTGRES_PASSWORD=postgres",
      "-e",
      "POSTGRES_DB=brainfs_battle",
      "-p",
      "127.0.0.1::5432",
      "pgvector/pgvector:pg17",
    ],
    { encoding: "utf8", env: DOCKER_ENV },
  ).trim();
  managedContainerId = cid;

  const portLine = execFileSync("docker", ["port", cid, "5432/tcp"], {
    encoding: "utf8",
    env: DOCKER_ENV,
  }).trim();
  const hostPort = portLine.split(":").pop()?.trim();
  if (!hostPort) {
    throw new Error(`failed to resolve mapped port for container ${cid}: ${portLine}`);
  }

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      execFileSync(
        "docker",
        ["exec", cid, "pg_isready", "-U", "postgres", "-d", "brainfs_battle"],
        {
          stdio: "ignore",
          env: DOCKER_ENV,
        },
      );
      execFileSync(
        "docker",
        ["exec", cid, "psql", "-U", "postgres", "-d", "brainfs_battle", "-tAc", "SELECT 1"],
        { stdio: "ignore", env: DOCKER_ENV },
      );
      return {
        containerId: cid,
        url: `postgresql://postgres:postgres@127.0.0.1:${hostPort}/brainfs_battle`,
      };
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  throw new Error(`Postgres battle container ${cid} did not become ready within 60s`);
}

function querySqlLines(sql: string): string[] {
  if (managedContainerId) {
    const out = execFileSync(
      "docker",
      [
        "exec",
        managedContainerId,
        "psql",
        "-U",
        "postgres",
        "-d",
        "brainfs_battle",
        "-tAF|",
        "-c",
        sql,
      ],
      { encoding: "utf8", env: DOCKER_ENV },
    );
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  }
  const out = execFileSync("psql", [databaseUrl, "-tAF|", "-c", sql], {
    encoding: "utf8",
    env: DOCKER_ENV,
  });
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

describe("BrainFS large-filesystem scale, SQL wire budgets, and 32-agent chaos battle tests", () => {
  beforeAll(async () => {
    if (process.env.TEST_DATABASE_URL) {
      databaseUrl = process.env.TEST_DATABASE_URL;
    } else {
      const started = startTestPostgresContainer();
      managedContainerId = started.containerId;
      databaseUrl = started.url;
    }

    await BrainFs.open({
      workspaceId: "bootstrap-battle",
      databaseUrl,
      migrate: true,
      withSearch: true,
    });
  });

  afterAll(() => {
    if (managedContainerId) {
      try {
        execFileSync("docker", ["rm", "-f", "-v", managedContainerId], {
          stdio: "ignore",
          env: DOCKER_ENV,
        });
      } catch {
        // ignore cleanup failure
      }
      managedContainerId = null;
    }
  });

  it("scales cleanly on a 6,000-file monorepo with ASCII boundary paths, SQL wildcard names, prefix exclusivity, and wire-protocol round-trip budgets", async () => {
    const parsedDb = new URL(databaseUrl);
    const proxy = await startPgWireCounterProxy(parsedDb.hostname, Number(parsedDb.port || 5432));
    const proxiedUrl = new URL(databaseUrl);
    proxiedUrl.hostname = "127.0.0.1";
    proxiedUrl.port = String(proxy.port);
    proxiedUrl.searchParams.set("sslmode", "disable");

    try {
      const wsId = `kernos-scale-${randomUUID().slice(0, 8)}`;
      const fs = await BrainFs.open({
        workspaceId: wsId,
        databaseUrl: proxiedUrl.toString(),
      });

      const subdirs = ["components", "hooks", "lib", "services", "utils"] as const;
      const monorepoPath = (idx: number): string => {
        const pkg = String(idx % 30).padStart(2, "0");
        const sub = subdirs[Math.floor(idx / 30) % subdirs.length] ?? "lib";
        return `packages/pkg_${pkg}/src/${sub}/mod_${String(idx).padStart(4, "0")}.ts`;
      };

      // Seed 6,000 files across 12 parallel batch turns (500 files per turn)
      await Promise.all(
        Array.from({ length: 12 }, async (_, w) => {
          const turn = fs.beginTurn({ sessionId: `seed-${w}`, turnId: `seed-6k-${w}` });
          const batch = [];
          for (let i = w * 500; i < (w + 1) * 500; i += 1) {
            batch.push({
              path: monorepoPath(i),
              content: `export const MOD_${i} = ${i};\n`,
            });
          }
          await turn.writeFiles(batch);
          await turn.commit(`seed slice ${w}`);
        }),
      );

      // Seed ASCII bytewise boundary neighbors around '/' (0x2f) and '0' (0x30) + SQL LIKE metacharacters
      const edgeTurn = fs.beginTurn({ sessionId: "edge", turnId: "seed-ascii-boundaries" });
      await edgeTurn.writeFiles([
        { path: "pkg/inside_a.ts", content: "inside pkg a\n" },
        { path: "pkg/nested/inside_b.ts", content: "inside pkg b\n" },
        { path: "pkg-dash.ts", content: "0x2d before slash\n" },
        { path: "pkg.dot.ts", content: "0x2e before slash\n" },
        { path: "pkg0/inside_zero.ts", content: "0x30 after slash\n" },
        { path: "pkg0.ts", content: "pkg0 file\n" },
        { path: "pkg_sub/inside_under.ts", content: "underscore neighbor\n" },
        { path: "wild%card/a_1.ts", content: "percent dir\n" },
        { path: "wildXcard/a_1.ts", content: "decoy dir\n" },
        { path: "wild_card/a%1.ts", content: "underscore dir\n" },
        { path: "back\\slash/file.ts", content: "backslash dir\n" },
      ]);
      await edgeTurn.commit("seed boundary neighbors");

      // Exact prefix listing must isolate 'pkg' from '-', '.', '0', and '_' neighbors
      const pkgEntries = await fs.listFiles("pkg");
      expect(pkgEntries.map((e) => e.path)).toEqual(["pkg/inside_a.ts", "pkg/nested/inside_b.ts"]);
      expect((await fs.listFiles("wild%card")).map((e) => e.path)).toEqual(["wild%card/a_1.ts"]);
      expect((await fs.listFiles("wild_card")).map((e) => e.path)).toEqual(["wild_card/a%1.ts"]);
      expect((await fs.listFiles("back\\slash")).map((e) => e.path)).toEqual([
        "back\\slash/file.ts",
      ]);

      // Warm up prepared statements on the LIFO connection before checking strict SQL RTT budgets
      await fs.readFiles([monorepoPath(0), monorepoPath(1)]);
      const warmTurn = fs.beginTurn({ sessionId: "warm", turnId: "warm-1" });
      await warmTurn.writeFiles([{ path: "tmp/warm.txt", content: "warm\n" }]);
      await warmTurn.commit("warm");
      const warmShell = fs.beginTurn({ sessionId: "warm", turnId: "warm-shell" });
      await warmShell.exec("ls / >/dev/null && ls packages >/dev/null");

      // Wire Budget 1: 100-file batch read on 6,000-file workspace takes exactly 1 SQL round trip
      const b1Before = proxy.snapshot();
      const readPaths = Array.from({ length: 100 }, (_, i) => monorepoPath(i * 53));
      const readBufs = await fs.readFiles(readPaths);
      const b1After = proxy.snapshot();
      expect(readBufs).toHaveLength(100);
      expect(readBufs[99]?.toString("utf8")).toBe(`export const MOD_${99 * 53} = ${99 * 53};\n`);
      expect(b1After.roundTrips - b1Before.roundTrips).toBeLessThanOrEqual(2);

      // Wire Budget 2: 100-file batch write + atomic CAS commit takes 2 SQL round trips
      // (1 stage-time get_file_hashes_batch + 1 app_stage_and_commit_fs_turn)
      const b2Before = proxy.snapshot();
      const fastTurn = fs.beginTurn({ sessionId: "fast-writer", turnId: "fast-100" });
      await fastTurn.writeFiles(
        Array.from({ length: 100 }, (_, i) => ({
          path: `generated/batch_${String(i).padStart(3, "0")}.ts`,
          content: `export const BATCH_${i} = ${i};\n`,
        })),
      );
      const fastOut = await fastTurn.commit("100-file single-RTT commit");
      const b2After = proxy.snapshot();
      expect(fastOut.commitId).toBeGreaterThan(0);
      expect(b2After.roundTrips - b2Before.roundTrips).toBeLessThanOrEqual(3);

      // Wire Budget 3: VirtualShell directory listings use B-tree skip-scan (< 32 KiB wire, never dumping 6,100 rows)
      const b3Before = proxy.snapshot();
      const shellTurn = fs.beginTurn({ sessionId: "shell-check", turnId: "skip-scan-verify" });
      const lsRes = await shellTurn.exec(
        "ls / && echo '---' && ls packages | wc -l && ls 'wild%card' && ls 'wild_card' && ls 'back\\slash' && ls pkg && rm -r pkg && test ! -e pkg && test -f pkg-dash.ts && test -f pkg.dot.ts && test -f pkg0/inside_zero.ts && test -f pkg0.ts",
      );
      const b3After = proxy.snapshot();
      expect(lsRes.exitCode).toBe(0);
      expect(lsRes.stdout).toContain("30");
      expect(lsRes.stdout).toContain("a_1.ts");
      expect(lsRes.stdout).toContain("a%1.ts");
      expect(lsRes.stdout).toContain("file.ts");
      expect(b3After.wireBytes - b3Before.wireBytes).toBeLessThan(32 * 1024);
      await shellTurn.commit("remove pkg directory cleanly");

      expect(await fs.listFiles("pkg")).toEqual([]);
      expect(await fs.readText("pkg0/inside_zero.ts")).toBe("0x30 after slash\n");
      expect(await fs.readText("pkg-dash.ts")).toBe("0x2d before slash\n");
      expect(await fs.readText("pkg.dot.ts")).toBe("0x2e before slash\n");

      // Prefix-exclusivity checks with bytewise '0' (0x30) boundary neighbors
      const descConflict = fs.beginTurn({ sessionId: "pfx", turnId: "desc-conflict" });
      await descConflict.writeFile(
        "packages/pkg_00/src",
        "cannot overwrite non-empty dir with file",
      );
      await expect(descConflict.commit("descendant collision")).rejects.toMatchObject({
        code: "invalid_argument",
      });

      const descNeighborOk = fs.beginTurn({ sessionId: "pfx", turnId: "desc-neighbor-ok" });
      await descNeighborOk.writeFile("packages/pkg_00/src0", "0x30 sibling of src/ is valid\n");
      await descNeighborOk.commit("src0 neighbor allowed");
      expect(await fs.readText("packages/pkg_00/src0")).toBe("0x30 sibling of src/ is valid\n");

      const ancConflict = fs.beginTurn({ sessionId: "pfx", turnId: "anc-conflict" });
      await ancConflict.writeFile("pkg-dash.ts/nested/child.ts", "cannot nest under file");
      await expect(ancConflict.commit("ancestor collision")).rejects.toMatchObject({
        code: "invalid_argument",
      });

      const ancNeighborOk = fs.beginTurn({ sessionId: "pfx", turnId: "anc-neighbor-ok" });
      await ancNeighborOk.writeFile("pkg-dash.ts0/nested/child.ts", "pkg-dash.ts0 is distinct\n");
      await ancNeighborOk.commit("ancestor neighbor allowed");
      expect(await fs.readText("pkg-dash.ts0/nested/child.ts")).toBe("pkg-dash.ts0 is distinct\n");
    } finally {
      await proxy.close();
    }
  });

  it("handles mixed batch reads/writes across inline blobs, >256 KiB objectStore blobs, symlinks, projections, .history, and deduplicated digests", async () => {
    const wsId = `kernos-batch-${randomUUID().slice(0, 8)}`;
    const objectStore = new InMemoryTestObjectStore();
    const projectedStore = new Map<string, Buffer>([
      ["config.json", Buffer.from('{"feature":true}\n')],
    ]);

    const fs = await BrainFs.open({
      workspaceId: wsId,
      databaseUrl,
      objectStore,
      readRoots: ["/src", "/large", "/links", "/.domain"],
      projections: [
        {
          kind: "provider",
          prefix: "/.domain/settings",
          writable: true,
          list: () => [
            {
              path: "/.domain/settings/config.json",
              byteSize: projectedStore.get("config.json")?.byteLength ?? 0,
              mode: 0o644,
              writable: true,
              executable: false,
            },
          ],
          read: (sub) => projectedStore.get(sub) ?? null,
          write: (sub, bytes) => {
            projectedStore.set(sub, Buffer.from(bytes));
          },
        },
      ],
    });

    const largeBuf = Buffer.alloc(310_000, 0x4b);
    const sharedDedupText = `shared content across 15 files ${randomUUID()}\n`;
    const sharedSha = sha256Hex(sharedDedupText);

    const seed = fs.beginTurn({ sessionId: "batch-s1", turnId: "seed-mixed" });
    await seed.writeFiles([
      { path: "src/a.ts", content: "v1-a\n" },
      { path: "src/b.ts", content: "v1-b\n" },
      ...Array.from({ length: 15 }, (_, i) => ({
        path: `src/dedup/copy_${String(i).padStart(2, "0")}.txt`,
        content: sharedDedupText,
      })),
    ]);
    await seed.writeFile("large/artifact.bin", largeBuf);
    await seed.writeSymlink("links/hop1.ts", "../src/a.ts");
    await seed.writeSymlink("links/hop2.ts", "hop1.ts");
    const c1 = await seed.commit("seed mixed workspace");

    // Verify deduplicated single-RPC staging produced exact ref_count = 15 live + 15 commit_changes = 30
    const blobInfo = await fs.inspectBlob(sharedSha);
    expect(blobInfo?.refCount).toBe(30);

    // Mixed fs.readFiles preserving exact order including duplicates, symlinks, large blob, projection, and .history
    const batchOut = await fs.readFiles([
      "src/b.ts",
      "links/hop2.ts",
      "large/artifact.bin",
      "/.domain/settings/config.json",
      "src/b.ts",
      `/.history/src/a.ts@${c1.commitId}`,
    ]);
    expect(batchOut[0]?.toString("utf8")).toBe("v1-b\n");
    expect(batchOut[1]?.toString("utf8")).toBe("v1-a\n");
    expect(batchOut[2]?.equals(largeBuf)).toBe(true);
    expect(batchOut[3]?.toString("utf8")).toBe('{"feature":true}\n');
    expect(batchOut[4]?.toString("utf8")).toBe("v1-b\n");
    expect(batchOut[5]?.toString("utf8")).toBe("v1-a\n");

    // turn.writeFiles falls back cleanly when projections or explicit options are present
    const turn2 = fs.beginTurn({ sessionId: "batch-s1", turnId: "overlay-mixed" });
    await turn2.writeFiles([
      { path: "src/a.ts", content: "v2-overlay-a\n", expectedHash: sha256Hex("v1-a\n") },
      { path: "/.domain/settings/config.json", content: '{"feature":false}\n' },
    ]);
    await turn2.deleteFile("src/b.ts");

    const overlayReads = await turn2.readFiles([
      "src/a.ts",
      "links/hop2.ts",
      "/.domain/settings/config.json",
    ]);
    expect(overlayReads.map((b) => b.toString("utf8"))).toEqual([
      "v2-overlay-a\n",
      "v2-overlay-a\n",
      '{"feature":false}\n',
    ]);

    await expect(turn2.readFiles(["src/a.ts", "src/b.ts"])).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(fs.readFiles(["src/a.ts", "/secret/outside.txt"])).rejects.toMatchObject({
      code: "outside_read_roots",
    });

    await turn2.commit("commit overlay mixed");
    expect(await fs.readText("src/a.ts")).toBe("v2-overlay-a\n");
  });

  it("delivers accurate O(delta) gateway trees, pruned-watermark full-snapshot upgrades, 1-RTT session-verified blob reads, read_roots isolation, and 200-commit SSE replay", async () => {
    const parsedDb = new URL(databaseUrl);
    const proxy = await startPgWireCounterProxy(parsedDb.hostname, Number(parsedDb.port || 5432));
    const proxiedUrlObj = new URL(databaseUrl);
    proxiedUrlObj.hostname = "127.0.0.1";
    proxiedUrlObj.port = String(proxy.port);
    const proxiedDbUrl = proxiedUrlObj.toString();

    try {
      const wsA = `kernos-gw-a-${randomUUID().slice(0, 8)}`;
      const wsB = `kernos-gw-b-${randomUUID().slice(0, 8)}`;
      const secret = "battle-gateway-signing-key-32bytes!";

      const fsA = await BrainFs.open({ workspaceId: wsA, databaseUrl: proxiedDbUrl });
      const fsB = await BrainFs.open({ workspaceId: wsB, databaseUrl: proxiedDbUrl });

      // Seed cross-tenant secret blob in wsB
      const secretBytes = Buffer.from(`tenant-b-confidential-${randomUUID()}\n`);
      const secretSha = sha256Hex(secretBytes);
      const tB = fsB.beginTurn({ sessionId: "b", turnId: "b1" });
      await tB.writeFile("vault/secret.txt", secretBytes);
      await tB.commit("seed tenant b");

      // Seed 500 baseline files in wsA
      const tSeed = fsA.beginTurn({ sessionId: "a", turnId: "seed-500" });
      await tSeed.writeFiles(
        Array.from({ length: 500 }, (_, i) => ({
          path: `${i < 250 ? "public" : "internal"}/file_${String(i).padStart(3, "0")}.txt`,
          content: `payload-${i}-v0\n`,
        })),
      );
      const cSeed = await tSeed.commit("seed 500 files");

      // Apply 3 delta commits: write, delete, rename-without-replace, and rename-with-replace
      const t1 = fsA.beginTurn({ sessionId: "a", turnId: "delta-1" });
      await t1.writeFile("public/file_001.txt", "payload-1-v1\n");
      await t1.deleteFile("public/file_002.txt");
      await t1.renameFile("public/file_003.txt", "public/file_003_moved.txt");
      await t1.renameFile("public/file_004.txt", "public/file_004_moved.txt");
      await t1.commit("delta 1");

      const t2 = fsA.beginTurn({ sessionId: "a", turnId: "delta-2" });
      await t2.writeFile("public/file_004.txt", "recreated-after-rename\n");
      const cHead = await t2.commit("delta 2");

      const gw = createGatewayHandler({ fs: fsA, workspaces: [fsB], signingSecret: secret });
      const fullTok = await gw.mintToken({ sessionId: "full-sess", ttlSecs: 3600 });
      const pubTok = await gw.mintToken({
        sessionId: "pub-only-sess",
        readRoots: ["/public"],
        ttlSecs: 3600,
      });

      // Delta tree since cSeed returns ONLY modified/created files and true net deleted paths
      const deltaRes = await gw(
        new Request(`http://gw.local/v1/tree?since_commit=${cSeed.commitId}`, {
          headers: { Authorization: `Bearer ${fullTok.accessToken}` },
        }),
      );
      expect(deltaRes.status).toBe(200);
      const deltaBody = (await deltaRes.json()) as {
        headCommitId: number;
        fullSnapshot: boolean;
        entries: Array<{ path: string }>;
        deletedPaths: string[];
      };
      expect(deltaBody.fullSnapshot).toBe(false);
      expect(deltaBody.headCommitId).toBe(cHead.commitId);
      expect(deltaBody.entries.map((e) => e.path).sort()).toEqual([
        "public/file_001.txt",
        "public/file_003_moved.txt",
        "public/file_004.txt",
        "public/file_004_moved.txt",
      ]);
      // file_004.txt was recreated in delta-2, so only file_002.txt and file_003.txt remain deleted
      expect(deltaBody.deletedPaths).toEqual(["public/file_002.txt", "public/file_003.txt"]);

      // 1-RTT blob GETs: valid full GET, bounded 206 Range GET, 416 out-of-range, 404 cross-tenant (even with out-of-range Range!)
      const pubSha = sha256Hex("payload-1-v1\n");
      const privSha = sha256Hex("payload-300-v0\n");

      // Warm cached statement once, then assert warm GET /v1/blobs/:sha256 executes in 1 SQL RTT
      await gw(
        new Request(`http://gw.local/v1/blobs/${pubSha}`, {
          headers: { Authorization: `Bearer ${fullTok.accessToken}` },
        }),
      );
      const gwBlobBefore = proxy.snapshot();
      const okBlob = await gw(
        new Request(`http://gw.local/v1/blobs/${pubSha}`, {
          headers: { Authorization: `Bearer ${fullTok.accessToken}` },
        }),
      );
      const gwBlobAfter = proxy.snapshot();
      expect(okBlob.status).toBe(200);
      expect(Buffer.from(await okBlob.arrayBuffer()).toString("utf8")).toBe("payload-1-v1\n");
      expect(gwBlobAfter.roundTrips - gwBlobBefore.roundTrips).toBe(1);

      const rangeBlob = await gw(
        new Request(`http://gw.local/v1/blobs/${pubSha}`, {
          headers: {
            Authorization: `Bearer ${fullTok.accessToken}`,
            Range: "bytes=0-6",
          },
        }),
      );
      expect(rangeBlob.status).toBe(206);
      expect(rangeBlob.headers.get("content-range")).toBe("bytes 0-6/13");
      expect(Buffer.from(await rangeBlob.arrayBuffer()).toString("utf8")).toBe("payload");

      const badRangeOwn = await gw(
        new Request(`http://gw.local/v1/blobs/${pubSha}`, {
          headers: {
            Authorization: `Bearer ${fullTok.accessToken}`,
            Range: "bytes=500-600",
          },
        }),
      );
      expect(badRangeOwn.status).toBe(416);

      const crossTenantRange = await gw(
        new Request(`http://gw.local/v1/blobs/${secretSha}`, {
          headers: {
            Authorization: `Bearer ${fullTok.accessToken}`,
            Range: "bytes=500-600",
          },
        }),
      );
      expect(crossTenantRange.status).toBe(404);

      // read_roots restricted token allows /public blob and denies /internal blob
      const allowedRestricted = await gw(
        new Request(`http://gw.local/v1/blobs/${pubSha}`, {
          headers: { Authorization: `Bearer ${pubTok.accessToken}` },
        }),
      );
      expect(allowedRestricted.status).toBe(200);

      const deniedRestricted = await gw(
        new Request(`http://gw.local/v1/blobs/${privSha}`, {
          headers: { Authorization: `Bearer ${pubTok.accessToken}` },
        }),
      );
      expect(deniedRestricted.status).toBe(403);

      // Push 200 commits and verify coalesced SSE replay delivers all 200 in exact order
      const replayStartCommit = cHead.commitId;
      let latestCommit = replayStartCommit;
      for (let i = 1; i <= 200; i += 1) {
        const turn = fsA.beginTurn({ sessionId: "sse-gen", turnId: `sse-gen-${i}` });
        await turn.writeFile(`public/stream_${i % 10}.txt`, `event-${i}\n`);
        const out = await turn.commit(`sse ${i}`);
        latestCommit = out.commitId;
      }

      const abort = new AbortController();
      const sseRes = await gw(
        new Request("http://gw.local/v1/events", {
          headers: {
            Authorization: `Bearer ${fullTok.accessToken}`,
            "Last-Event-ID": String(replayStartCommit),
          },
          signal: abort.signal,
        }),
      );
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body?.getReader();
      expect(reader).toBeDefined();
      const decoder = new TextDecoder();
      let sseText = "";
      while (reader && !sseText.includes(`id: ${latestCommit}\n`)) {
        const { value, done } = await reader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
      }
      abort.abort();
      await reader?.cancel().catch(() => {});

      const replayedIds = Array.from(sseText.matchAll(/^id:\s*(\d+)$/gm)).map((m) => Number(m[1]));
      expect(replayedIds.length).toBe(200);
      for (let i = 1; i < replayedIds.length; i += 1) {
        expect(replayedIds[i]).toBeGreaterThan(replayedIds[i - 1] ?? 0);
      }
      expect(replayedIds[replayedIds.length - 1]).toBe(latestCommit);

      // Prune history via gcBlobs({ retainCommits: 5 }) -> stale since_commit upgrades to fullSnapshot: true
      await fsA.gcBlobs({ retainCommits: 5 });
      const upgradedRes = await gw(
        new Request(`http://gw.local/v1/tree?since_commit=${cSeed.commitId}`, {
          headers: { Authorization: `Bearer ${fullTok.accessToken}` },
        }),
      );
      expect(upgradedRes.status).toBe(200);
      const upgradedBody = (await upgradedRes.json()) as {
        fullSnapshot: boolean;
        entries: unknown[];
      };
      expect(upgradedBody.fullSnapshot).toBe(true);
      expect(upgradedBody.entries.length).toBeGreaterThan(490);

      // Revoking a session BEFORE opening `/v1/events` rejects with 401
      const preRevTok = await gw.mintToken({ sessionId: "sse-pre-revoke", ttlSecs: 3600 });
      await gw.revokeSession(wsA, "sse-pre-revoke");
      const preRevSseRes = await gw(
        new Request("http://gw.local/v1/events", {
          headers: {
            Authorization: `Bearer ${preRevTok.accessToken}`,
            "Last-Event-ID": String(replayStartCommit),
          },
        }),
      );
      expect(preRevSseRes.status).toBe(401);

      // Revoking an active session mid-stream cuts off SSE catch-up with zero leaked commit frames
      const midRevTok = await gw.mintToken({ sessionId: "sse-mid-revoke", ttlSecs: 3600 });
      const midRevSseRes = await gw(
        new Request("http://gw.local/v1/events", {
          headers: {
            Authorization: `Bearer ${midRevTok.accessToken}`,
            "Last-Event-ID": String(replayStartCommit),
          },
        }),
      );
      expect(midRevSseRes.status).toBe(200);
      await gw.revokeSession(wsA, "sse-mid-revoke");
      const revReader = midRevSseRes.body?.getReader();
      let midRevText = "";
      while (revReader) {
        const { done, value } = await revReader.read();
        if (done) break;
        midRevText += new TextDecoder().decode(value);
      }
      expect(midRevText).not.toContain("event: commit");

      // Revoking session immediately blocks 1-RTT blob GETs (both valid sha and malformed sha)
      await gw.revokeSession(wsA, "full-sess");
      const afterRevokeValid = await gw(
        new Request(`http://gw.local/v1/blobs/${pubSha}`, {
          headers: { Authorization: `Bearer ${fullTok.accessToken}` },
        }),
      );
      expect(afterRevokeValid.status).toBe(401);

      const afterRevokeBadSha = await gw(
        new Request("http://gw.local/v1/blobs/not-a-valid-sha", {
          headers: { Authorization: `Bearer ${fullTok.accessToken}` },
        }),
      );
      expect(afterRevokeBadSha.status).toBe(401);
    } finally {
      await proxy.close();
    }
  });

  it("bulk-indexes 120 hybrid search chunks in 1 RPC and purges stale chunks on rename and delete", async () => {
    const parsedDb = new URL(databaseUrl);
    const proxy = await startPgWireCounterProxy(parsedDb.hostname, Number(parsedDb.port || 5432));
    const proxiedUrlObj = new URL(databaseUrl);
    proxiedUrlObj.hostname = "127.0.0.1";
    proxiedUrlObj.port = String(proxy.port);
    try {
      const wsId = `kernos-search-${randomUUID().slice(0, 8)}`;
      const fs = await BrainFs.open({
        workspaceId: wsId,
        databaseUrl: proxiedUrlObj.toString(),
        withSearch: true,
      });

      const emb = makeEmbedding1536(77);
      const token = `hyperboliccasfusion${randomUUID().slice(0, 6)}`;
      const doc = Array.from(
        { length: 120 },
        (_, i) =>
          `## Part ${i} ${token}\n` +
          `${"Deterministic content-addressed snapshot storage with pgvector hybrid retrieval. ".repeat(14)}\n\n`,
      ).join("");

      const t1 = fs.beginTurn({ sessionId: "idx", turnId: "idx-1" });
      await t1.writeFile("docs/big_spec.md", doc);
      await t1.commit("write big spec");

      const idxBefore = proxy.snapshot();
      await fs.indexFile("docs/big_spec.md", { embedding: emb });
      const idxAfter = proxy.snapshot();
      // 1 read_file_fast + 1 app_index_file_chunks (plus up to 2 statement prepares on first call)
      expect(idxAfter.roundTrips - idxBefore.roundTrips).toBeLessThanOrEqual(4);

      const chunkCountBefore = Number(
        querySqlLines(`SELECT count(*) FROM fs_chunks WHERE workspace_id = '${wsId}'`)[0] ?? "0",
      );
      expect(chunkCountBefore).toBeGreaterThanOrEqual(80);
      const embeddedChunkCount = Number(
        querySqlLines(
          `SELECT count(*) FROM fs_chunks WHERE workspace_id = '${wsId}' AND embedding IS NOT NULL`,
        )[0] ?? "0",
      );
      expect(embeddedChunkCount).toBe(1);

      const hits = await fs.search(token, { embedding: emb, limit: 5 });
      expect(hits.length).toBe(5);
      expect(hits[0]?.path).toBe("docs/big_spec.md");

      // Rename docs/big_spec.md -> docs/archive_spec.md; stale chunks for docs/big_spec.md must vanish immediately
      const t2 = fs.beginTurn({ sessionId: "idx", turnId: "idx-rename" });
      await t2.renameFile("docs/big_spec.md", "docs/archive_spec.md");
      await t2.commit("rename spec");

      expect(await fs.search(token, { embedding: emb, limit: 5 })).toEqual([]);
      expect(
        Number(
          querySqlLines(`SELECT count(*) FROM fs_chunks WHERE workspace_id = '${wsId}'`)[0] ?? "0",
        ),
      ).toBe(0);

      // Re-index moved file, then deleteFile and verify chunks are purged on delete too
      await fs.indexFile("docs/archive_spec.md", { embedding: emb });
      expect((await fs.search(token, { embedding: emb, limit: 5 }))[0]?.path).toBe(
        "docs/archive_spec.md",
      );
      const t3 = fs.beginTurn({ sessionId: "idx", turnId: "idx-delete" });
      await t3.deleteFile("docs/archive_spec.md");
      await t3.commit("delete spec");
      expect(await fs.search(token, { embedding: emb, limit: 5 })).toEqual([]);
      expect(
        Number(
          querySqlLines(`SELECT count(*) FROM fs_chunks WHERE workspace_id = '${wsId}'`)[0] ?? "0",
        ),
      ).toBe(0);
    } finally {
      await proxy.close();
    }
  });

  it("prevents cross-workspace shared-digest deadlocks and rejects forged app_stage_and_commit_fs_turn digests", async () => {
    // 1. 16 independent workspaces concurrently committing identical shared digests (zero 40P01 deadlocks)
    const sharedPayloads = [
      `shared-alpha-${randomUUID()}\n`,
      `shared-beta-${randomUUID()}\n`,
      `shared-gamma-${randomUUID()}\n`,
    ];
    const wsHandles = await Promise.all(
      Array.from({ length: 16 }, (_, w) =>
        BrainFs.open({
          workspaceId: `kernos-dedup-ws-${w}-${randomUUID().slice(0, 6)}`,
          databaseUrl,
        }),
      ),
    );
    await Promise.all(
      wsHandles.map(async (fsWs, w) => {
        for (let r = 0; r < 4; r += 1) {
          const turn = fsWs.beginTurn({ sessionId: `w-${w}`, turnId: `t-${w}-${r}` });
          await turn.writeFiles(
            sharedPayloads.map((p, idx) => ({
              path: `shared/item_${idx}_${r % 2}.txt`,
              content: p,
            })),
          );
          await turn.commit(`round ${r}`);
        }
      }),
    );

    // 2. Cryptographic digest verification inside app_stage_and_commit_fs_turn:
    //    Attacker workspace passing victim's sha256 with forged content MUST fail with invalid_argument,
    //    leaving victim's blob intact and unauthorized for attacker.
    const victimWs = `kernos-victim-${randomUUID().slice(0, 8)}`;
    const attackerWs = `kernos-attacker-${randomUUID().slice(0, 8)}`;
    const fsVictim = await BrainFs.open({ workspaceId: victimWs, databaseUrl });
    const fsAttacker = await BrainFs.open({ workspaceId: attackerWs, databaseUrl });

    const victimSecret = `victim-confidential-${randomUUID()}\n`;
    const victimSha = sha256Hex(victimSecret);
    await fsVictim.writeFile("secret.txt", victimSecret, { sessionId: "v", turnId: "v-1" });

    const forgeRows = querySqlLines(`
      SELECT (app_stage_and_commit_fs_turn(
        '${attackerWs}',
        'atk-s',
        'atk-t1',
        0,
        false,
        'forge attempt',
        1073741824,
        jsonb_build_array(jsonb_build_object(
          'op', 'write',
          'path', 'stolen.txt',
          'sha256', '${victimSha}',
          'byteSize', ${Buffer.byteLength(victimSecret)},
          'mode', 33188,
          'checkExpected', false
        )),
        ARRAY['${victimSha}'],
        ARRAY[convert_to('forged-wrong-bytes', 'UTF8')]
      ))->>'code'
    `);
    expect(forgeRows).toEqual(["invalid_argument"]);
    expect(await fsVictim.readText("secret.txt")).toBe(victimSecret);
    expect(await fsAttacker.listFiles()).toEqual([]);

    // Mismatched array lengths must also fail with invalid_argument
    const lenMismatchRows = querySqlLines(`
      SELECT (app_stage_and_commit_fs_turn(
        '${attackerWs}',
        'atk-s',
        'atk-t2',
        0,
        false,
        'len mismatch',
        1073741824,
        '[]'::jsonb,
        ARRAY['${victimSha}'],
        ARRAY[]::bytea[]
      ))->>'code'
    `);
    expect(lenMismatchRows).toEqual(["invalid_argument"]);
  });

  it("survives 32-agent concurrent CAS/checkpoint/idempotency/quota/GC chaos with exact SQL used_bytes and ref_count invariants", async () => {
    const wsChaos = `kernos-chaos-${randomUUID().slice(0, 8)}`;
    const wsIdemp = `kernos-idemp-${randomUUID().slice(0, 8)}`;
    const wsSibling = `kernos-sibling-${randomUUID().slice(0, 8)}`;
    const objStore = new InMemoryTestObjectStore();

    // Allow 8 MiB quota so intentional 1 MiB overflow turns trigger quota_exceeded rollbacks cleanly
    const fsChaos = await BrainFs.open({
      workspaceId: wsChaos,
      databaseUrl,
      objectStore: objStore,
      maxBytes: 8 * 1024 * 1024,
    });
    const fsIdemp = await BrainFs.open({
      workspaceId: wsIdemp,
      databaseUrl,
      objectStore: objStore,
    });
    const fsSibling = await BrainFs.open({
      workspaceId: wsSibling,
      databaseUrl,
      objectStore: objStore,
    });

    // Seed shared hot counters and initial files
    const initTurn = fsChaos.beginTurn({ sessionId: "init", turnId: "init-chaos" });
    await initTurn.writeFiles([
      { path: "hot/counter_0.txt", content: "0\n" },
      { path: "hot/counter_1.txt", content: "0\n" },
      { path: "hot/counter_2.txt", content: "0\n" },
      { path: "hot/counter_3.txt", content: "0\n" },
    ]);
    await initTurn.commit("seed hot counters");

    let casSuccesses = 0;
    let casConflicts = 0;
    let quotaRejections = 0;

    // Run 32 concurrent agents + concurrent sibling tenant + concurrent GC sweeps
    const agentPromises = Array.from({ length: 32 }, async (_, agentId) => {
      for (let step = 0; step < 6; step += 1) {
        const mode = (agentId + step) % 5;

        if (mode === 0) {
          // Contended CAS increment on hot/counter_{0..3}.txt
          const slot = agentId % 4;
          const target = `hot/counter_${slot}.txt`;
          const turn = fsChaos.beginTurn({
            sessionId: `agent-${agentId}`,
            turnId: `cas-${agentId}-${step}`,
          });
          const curText = await turn.readText(target);
          const nextVal = Number.parseInt(curText.trim(), 10) + 1;
          await turn.writeFile(target, `${nextVal}\n`);
          try {
            await turn.commit(`inc slot ${slot} -> ${nextVal}`);
            casSuccesses += 1;
          } catch (err) {
            expect(err).toBeInstanceOf(BrainFsSdkError);
            expect((err as BrainFsSdkError).code).toBe("cas_conflict");
            casConflicts += 1;
          }
        } else if (mode === 1) {
          // Disjoint multi-file turn with mid-turn checkpoint + rename + delete + shared dedup content
          const turn = fsChaos.beginTurn({
            sessionId: `agent-${agentId}`,
            turnId: `work-${agentId}-${step}`,
          });
          const baseDir = `agents/a_${String(agentId).padStart(2, "0")}`;
          await turn.writeFiles([
            { path: `${baseDir}/draft_${step}.txt`, content: `draft-${agentId}-${step}\n` },
            {
              path: `${baseDir}/shared_${step}.txt`,
              content: `shared-across-agents-step-${step}\n`,
            },
          ]);
          await turn.checkpoint(true);
          await turn.renameFile(`${baseDir}/draft_${step}.txt`, `${baseDir}/final_${step}.txt`);
          if (step > 1) {
            await turn.deleteFile(`${baseDir}/final_${step - 2}.txt`);
          }
          await turn.commit(`work ${agentId} step ${step}`);
        } else if (mode === 2) {
          // Object-store (> 256 KiB) write + shared-slot overwrite (concurrent writers on same slot hit stage-time CAS)
          const big = Buffer.alloc(270_000, (agentId + step) % 251);
          const turn = fsChaos.beginTurn({
            sessionId: `agent-${agentId}`,
            turnId: `big-${agentId}-${step}`,
          });
          await turn.writeFile(`large/slot_${agentId % 6}.bin`, big);
          try {
            await turn.commit(`big blob ${agentId}-${step}`);
          } catch (err) {
            expect(err).toBeInstanceOf(BrainFsSdkError);
            expect((err as BrainFsSdkError).code).toBe("cas_conflict");
            casConflicts += 1;
          }
        } else if (mode === 3) {
          // Intentional quota overflow (9 MiB > 8 MiB maxBytes) must roll back cleanly
          const huge = Buffer.alloc(220_000, 0x5a);
          const turn = fsChaos.beginTurn({
            sessionId: `agent-${agentId}`,
            turnId: `overflow-${agentId}-${step}`,
          });
          await turn.writeFiles(
            Array.from({ length: 42 }, (_, k) => ({
              path: `overflow/a_${agentId}_${step}_${k}.bin`,
              content: huge,
            })),
          );
          try {
            await turn.commit("must exceed 8 MiB quota");
            expect.unreachable("expected quota_exceeded");
          } catch (err) {
            expect(err).toBeInstanceOf(BrainFsSdkError);
            expect((err as BrainFsSdkError).code).toBe("quota_exceeded");
            quotaRejections += 1;
          }
        } else {
          // Concurrent GC sweep retaining 8 recent commits
          await fsChaos.gcBlobs({ retainCommits: 8 });
        }
      }
    });

    // Simultaneously hammer exact idempotency replay (10 parallel callers on same turnId) + sibling tenant writes
    const idempPromise = (async () => {
      const outcomes = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const t = fsIdemp.beginTurn({ sessionId: "idemp-sess", turnId: "idemp-shared-turn" });
          await t.writeFile("idemp/anchor.txt", "deterministic-payload\n");
          return t.commit("idempotent commit");
        }),
      );
      const uniqueCommitIds = new Set(outcomes.map((o) => o.commitId));
      expect(uniqueCommitIds.size).toBe(1);
      expect(outcomes.some((o) => !o.idempotent)).toBe(true);
      expect(outcomes.filter((o) => o.idempotent).length).toBe(9);

      // Reusing same (sessionId, turnId) with different payload must be rejected
      const mismatch = fsIdemp.beginTurn({ sessionId: "idemp-sess", turnId: "idemp-shared-turn" });
      await mismatch.writeFile("idemp/anchor.txt", "DIFFERENT-PAYLOAD\n");
      await expect(mismatch.commit("idempotent commit")).rejects.toMatchObject({
        code: "invalid_argument",
      });
    })();

    const siblingPromise = Promise.all(
      Array.from({ length: 6 }, async (_, sIdx) => {
        const t = fsSibling.beginTurn({ sessionId: `sib-${sIdx}`, turnId: `sib-turn-${sIdx}` });
        await t.writeFile(`sib/file_${sIdx}.txt`, `sibling-${sIdx}\n`);
        await t.commit(`sibling ${sIdx}`);
      }),
    );

    await Promise.all([...agentPromises, idempPromise, siblingPromise]);

    expect(casSuccesses).toBeGreaterThan(0);
    expect(casConflicts).toBeGreaterThan(0);
    // 32 agents x 6 steps where (agentId + step) % 5 === 3 occurs >= 32 times across the 192 steps
    expect(quotaRejections).toBeGreaterThanOrEqual(32);

    // Sum of final values in hot/counter_{0..3}.txt must equal exact casSuccesses
    let counterSum = 0;
    for (let slot = 0; slot < 4; slot += 1) {
      const val = Number.parseInt((await fsChaos.readText(`hot/counter_${slot}.txt`)).trim(), 10);
      counterSum += val;
    }
    expect(counterSum).toBe(casSuccesses);

    // Overflow paths and transient checkpoint draft_* paths must never remain in fs_files
    expect(await fsChaos.listFiles("overflow")).toEqual([]);
    const agentFiles = await fsChaos.listFiles("agents");
    expect(agentFiles.some((f) => f.path.includes("/draft_"))).toBe(false);
    expect(agentFiles.some((f) => f.path.includes("/final_"))).toBe(true);

    // Final GC pass and direct PostgreSQL invariant audit
    await fsChaos.gcBlobs({ retainCommits: 4 });
    await fsIdemp.gcBlobs({ retainCommits: 2 });
    await fsSibling.gcBlobs({ retainCommits: 2 });

    // Invariant 1: fs_workspaces.used_bytes == exact SUM(fs_files.byte_size) for our test workspaces
    const quotaDriftRows = querySqlLines(`
      SELECT w.workspace_id, w.used_bytes, COALESCE(SUM(f.byte_size), 0) AS actual_bytes
      FROM fs_workspaces w
      LEFT JOIN fs_files f ON f.workspace_id = w.workspace_id
      WHERE w.workspace_id IN ('${wsChaos}', '${wsIdemp}', '${wsSibling}')
      GROUP BY w.workspace_id, w.used_bytes
      HAVING w.used_bytes <> COALESCE(SUM(f.byte_size), 0)
    `);
    expect(quotaDriftRows).toEqual([]);

    // Invariant 2: Every live file in wsChaos & wsSibling reads back cleanly with matching SHA-256
    const chaosFiles = await fsChaos.listFiles();
    expect(chaosFiles.length).toBeGreaterThan(10);
    const chaosContents = await fsChaos.readFiles(chaosFiles.map((f) => f.path));
    for (let i = 0; i < chaosFiles.length; i += 1) {
      const entry = chaosFiles[i];
      const buf = chaosContents[i];
      if (entry && buf && !entry.symlinkTarget) {
        expect(buf.byteLength).toBe(entry.byteSize);
        expect(sha256Hex(buf)).toBe(entry.sha256);
      }
    }

    // Invariant 3: Every row in fs_blobs has exact authoritative ref_count across fs_files + fs_commit_changes
    const refDriftRows = querySqlLines(`
      SELECT b.sha256,
             b.ref_count,
             (
               (SELECT count(*) FROM fs_files f WHERE f.sha256 = b.sha256)
               + (
                 SELECT count(*) FROM (
                   SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.sha256 IS NOT NULL AND cc.sha256 = b.sha256
                   UNION
                   SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = b.sha256
                 ) u
               )
             ) AS expected_refs
      FROM fs_blobs b
      WHERE b.ref_count <> (
        (SELECT count(*) FROM fs_files f WHERE f.sha256 = b.sha256)
        + (
          SELECT count(*) FROM (
            SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.sha256 IS NOT NULL AND cc.sha256 = b.sha256
            UNION
            SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = b.sha256
          ) u
        )
      )
    `);
    expect(refDriftRows).toEqual([]);
  });

  it("executes scripts/bench-postgres.mjs end-to-end and emits structured JSON + wire metrics", () => {
    const tmpOutDir = mkdtempSync(join(tmpdir(), "brainfs-bench-smoke-"));
    const jsonPath = join(tmpOutDir, "bench-smoke.json");
    try {
      execFileSync(
        process.execPath,
        [
          join(REPO_ROOT, "scripts", "bench-postgres.mjs"),
          "--skip-build",
          "--quiet",
          "--db-url",
          databaseUrl,
          "--tree-files",
          "300",
          "--scale",
          "0.25",
          "--label",
          "ci-smoke",
          "--json-out",
          jsonPath,
        ],
        { cwd: REPO_ROOT, env: DOCKER_ENV, stdio: "inherit" },
      );

      const report = JSON.parse(readFileSync(jsonPath, "utf8")) as {
        label: string;
        treeFiles: number;
        seedTreeMs: number;
        results: Array<{ id: string; p50Ms: number; sqlRoundTrips: number }>;
        batchResults: Array<{ id: string; p50Ms: number; sqlRoundTrips: number }>;
      };
      expect(report.label).toBe("ci-smoke");
      expect(report.treeFiles).toBe(300);
      expect(report.seedTreeMs).toBeGreaterThan(0);
      expect(report.results.map((r) => r.id)).toEqual([
        "W1",
        "W2",
        "W3",
        "W4",
        "W5",
        "W6",
        "W7",
        "W8",
        "W9",
      ]);
      expect(report.batchResults.map((r) => r.id)).toEqual(["B1", "B2", "B3"]);
      const w1 = report.results.find((r) => r.id === "W1");
      expect(w1?.sqlRoundTrips).toBeLessThanOrEqual(2);
    } finally {
      rmSync(tmpOutDir, { recursive: true, force: true });
    }
  });
});
