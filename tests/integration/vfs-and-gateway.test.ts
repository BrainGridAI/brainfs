import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BrainFs, type BrainFsObjectStore, type BrainFsSdkError } from "brainfs";
import { createBrainFsTools } from "brainfs/ai";
import { createGatewayHandler, mintGatewayToken } from "brainfs/gateway";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DOCKER_ENV = {
  ...process.env,
  PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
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

let databaseUrl = "";
let managedContainerId: string | null = null;

function startTestPostgresContainer(): { containerId: string; url: string } {
  const name = `brainfs-it-${randomUUID().slice(0, 8)}`;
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
      "POSTGRES_DB=brainfs_test",
      "-p",
      "127.0.0.1::5432",
      "pgvector/pgvector:pg17",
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

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    try {
      execFileSync("docker", ["exec", cid, "pg_isready", "-U", "postgres", "-d", "brainfs_test"], {
        stdio: "ignore",
        env: DOCKER_ENV,
      });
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
  throw new Error(`Postgres test container ${cid} did not become ready within 25s`);
}

describe("BrainFS Postgres VFS integration scenarios", () => {
  beforeAll(async () => {
    if (process.env.TEST_DATABASE_URL) {
      databaseUrl = process.env.TEST_DATABASE_URL;
    } else {
      const started = startTestPostgresContainer();
      managedContainerId = started.containerId;
      databaseUrl = started.url;
    }

    // Apply core + search migrations once before scenarios run.
    await BrainFs.open({
      workspaceId: "bootstrap-migrations",
      databaseUrl,
      migrate: true,
      withSearch: true,
    });
  });

  afterAll(() => {
    if (managedContainerId) {
      try {
        execFileSync("docker", ["rm", "-f", managedContainerId], {
          stdio: "ignore",
          env: DOCKER_ENV,
        });
      } catch {
        // container already removed
      }
    }
  });

  describe("R1: Blob tiering, modes, symlinks, max_bytes quota, and GC", () => {
    async function seedKernos1MiB(suffix: string): Promise<{
      wsId: string;
      fs: BrainFs;
      objectStore: InMemoryTestObjectStore;
    }> {
      const wsId = `kernos-ac1-${suffix}-${randomUUID().slice(0, 6)}`;
      const objectStore = new InMemoryTestObjectStore();
      const fs = await BrainFs.open({
        workspaceId: wsId,
        databaseUrl,
        objectStore,
        maxBytes: 1_048_576,
      });
      const seedTurn = fs.beginTurn({ sessionId: "seed", turnId: "seed-1" });
      await seedTurn.writeFile("seed.txt", Buffer.alloc(1024, "s"));
      await seedTurn.commit("seed 1024 bytes");
      return { wsId, fs, objectStore };
    }

    it('BFS-1 AC1.1: "bin/run.sh" of 120 bytes with mode 0755 and symlink "run" -> "bin/run.sh"', async () => {
      const { fs, objectStore } = await seedKernos1MiB("1");
      const script = Buffer.from(`#!/bin/sh\necho "hello"\n${"#".repeat(97)}`);
      expect(script.byteLength).toBe(120);

      const turn = fs.beginTurn({ sessionId: "dev", turnId: "ac1-1" });
      await turn.writeFile("bin/run.sh", script, { mode: 0o755 });
      await turn.writeSymlink("run", "bin/run.sh");
      const commit = await turn.commit("add executable and symlink");

      expect(commit.commitId).toBeGreaterThan(0);
      const runShStat = await fs.statFile("bin/run.sh");
      expect(runShStat?.mode).toBe(0o755);
      const blobMeta = await fs.inspectBlob(sha256Hex(script));
      expect(blobMeta?.inlineBytes).toBe(120);
      expect(blobMeta?.storageKey).toBeNull();
      expect(objectStore.objects.size).toBe(0);

      const linkStat = await fs.statFile("run");
      expect(linkStat?.symlinkTarget).toBe("bin/run.sh");
      const dereferenced = await fs.readFile("run");
      expect(dereferenced.equals(script)).toBe(true);
    });

    it('BFS-1 AC1.2: "bundle.bin" of 300000 bytes with mode 0644', async () => {
      const { fs, objectStore } = await seedKernos1MiB("2");
      const bundle = Buffer.alloc(300_000, 0x42);
      const expectedSha = sha256Hex(bundle);

      const turn = fs.beginTurn({ sessionId: "dev", turnId: "ac1-2" });
      await turn.writeFile("bundle.bin", bundle, { mode: 0o644 });
      await turn.commit("store 300k bundle");

      const fileStat = await fs.statFile("bundle.bin");
      expect(fileStat?.sha256).toBe(expectedSha);
      expect(fileStat?.mode).toBe(0o644);

      const blobRow = await fs.inspectBlob(expectedSha);
      expect(blobRow?.inlineBytes).toBe(0);
      expect(blobRow?.storageKey).toBe(expectedSha);
      expect(objectStore.objects.has(expectedSha)).toBe(true);

      const roundTrip = await fs.readFile("bundle.bin");
      expect(roundTrip.equals(bundle)).toBe(true);
    });

    it('BFS-1 AC1.3: "oversize.bin" of 1048000 bytes', async () => {
      const { fs } = await seedKernos1MiB("3");
      const oversize = Buffer.alloc(1_048_000, 0x7a);

      const turn = fs.beginTurn({ sessionId: "dev", turnId: "ac1-3" });
      await turn.writeFile("oversize.bin", oversize);

      await expect(turn.commit("attempt quota overflow")).rejects.toMatchObject({
        code: "quota_exceeded",
      });

      const files = await fs.listFiles();
      expect(files.map((f) => f.path)).toEqual(["seed.txt"]);
      const stat = await fs.stat();
      expect(stat.usedBytes).toBe(1024);
    });

    it('BFS-1 AC1.4: copying "bundle.bin" (600000 bytes) via rename over a 10-byte path after another 500000-byte file exists', async () => {
      const wsId = `kernos-ac1-4-${randomUUID().slice(0, 6)}`;
      const objectStore = new InMemoryTestObjectStore();
      // Start with seed.txt (1024) + bundle.bin (600000) + other.bin (440000) + target.txt (10) = 1,041,034 <= 1,048,576,
      // or stage 500000-byte file + copy-rename 600000-byte bundle.bin over 10-byte path (total > max_bytes).
      const fs = await BrainFs.open({
        workspaceId: wsId,
        databaseUrl,
        objectStore,
        maxBytes: 1_120_000,
      });

      const prep = fs.beginTurn({ sessionId: "dev", turnId: "prep-ac1-4" });
      await prep.writeFile("seed.txt", Buffer.alloc(1024, "s"));
      await prep.writeFile("bundle.bin", Buffer.alloc(600_000, "b"));
      await prep.writeFile("other.bin", Buffer.alloc(500_000, "o"));
      await prep.writeFile("tiny.txt", Buffer.alloc(10, "t"));
      await prep.commit("prepare near-quota workspace");

      const beforeStat = await fs.stat();
      expect(beforeStat.usedBytes).toBe(1_101_034);

      // Copy-renaming bundle.bin (600,000 bytes) over tiny.txt (10 bytes) pushes total to 1,701,024 > max_bytes
      const overflowTurn = fs.beginTurn({ sessionId: "dev", turnId: "overflow-copy-rename" });
      await overflowTurn.renameFile("bundle.bin", "tiny.txt", { copySource: true });

      await expect(overflowTurn.commit("copy via rename over 10-byte path")).rejects.toMatchObject({
        code: "quota_exceeded",
      });

      const afterStat = await fs.stat();
      expect(afterStat.usedBytes).toBe(beforeStat.usedBytes);
      const tinyContent = await fs.readFile("tiny.txt");
      expect(tinyContent.byteLength).toBe(10);
    });

    it("BFS-1 AC2: Reference-counted garbage collection removes only unreferenced object-storage blobs", async () => {
      const wsId = `kernos-ac2-${randomUUID().slice(0, 6)}`;
      const objectStore = new InMemoryTestObjectStore();
      const fs = await BrainFs.open({
        workspaceId: wsId,
        databaseUrl,
        objectStore,
      });

      const sharedBytes = Buffer.alloc(300_000, 0xaa);
      const tempBytes = Buffer.alloc(300_000, 0xbb);
      const sharedSha = sha256Hex(sharedBytes);
      const tempSha = sha256Hex(tempBytes);

      const t1 = fs.beginTurn({ sessionId: "dev", turnId: "t1" });
      await t1.writeFile("a.bin", sharedBytes);
      await t1.writeFile("b.bin", sharedBytes);
      await t1.writeFile("temp.bin", tempBytes);
      await t1.commit("write shared and temp blobs");

      expect(objectStore.objects.has(sharedSha)).toBe(true);
      expect(objectStore.objects.has(tempSha)).toBe(true);

      const t2 = fs.beginTurn({ sessionId: "dev", turnId: "t2" });
      await t2.deleteFile("b.bin");
      await t2.deleteFile("temp.bin");
      await t2.commit("remove temp.bin and duplicate b.bin");

      // Run GC with retainCommits = 0 so deleted blobs fall outside the retained history window.
      const gcRes = await fs.gcBlobs({ retainCommits: 0 });
      expect(gcRes.deletedBlobs).toContain(tempSha);
      expect(gcRes.deletedBlobs).not.toContain(sharedSha);

      expect(objectStore.objects.has(tempSha)).toBe(false);
      expect(objectStore.objects.has(sharedSha)).toBe(true);

      const remainingA = await fs.readFile("a.bin");
      expect(remainingA.equals(sharedBytes)).toBe(true);
    });
  });

  describe("R2: Atomic Compare-And-Set commits and turn idempotency", () => {
    async function seedCasWorkspace(suffix: string): Promise<{
      fs: BrainFs;
      h1: string;
      h2: string;
    }> {
      const wsId = `kernos-ac3-${suffix}-${randomUUID().slice(0, 6)}`;
      const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
      const idxSeed = "export const v = 1;\n";
      const readmeSeed = "# Kernos\n";
      const seed = fs.beginTurn({ sessionId: "init", turnId: "seed" });
      await seed.writeFile("src/index.ts", idxSeed);
      await seed.writeFile("README.md", readmeSeed);
      await seed.commit("seed workspace");
      return { fs, h1: sha256Hex(idxSeed), h2: sha256Hex(readmeSeed) };
    }

    it('BFS-1 AC3.1: turn ("s1", "t1") updating "src/index.ts" (expected "h1") and "README.md" (expected "h2")', async () => {
      const { fs, h1, h2 } = await seedCasWorkspace("1");
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "t1" });
      await turn.writeFile("src/index.ts", "export const v = 2;\n", { expectedHash: h1 });
      await turn.writeFile("README.md", "# Kernos v2\n", { expectedHash: h2 });
      const c1 = await turn.commit("update both");

      expect(c1.idempotent).toBe(false);
      expect(await fs.readText("src/index.ts")).toBe("export const v = 2;\n");
      expect(await fs.readText("README.md")).toBe("# Kernos v2\n");
    });

    it('BFS-1 AC3.2: a retry of ("s1", "t1") with the same payload after c1 succeeded', async () => {
      const { fs, h1, h2 } = await seedCasWorkspace("2");
      const turn1 = fs.beginTurn({ sessionId: "s1", turnId: "t1" });
      await turn1.writeFile("src/index.ts", "export const v = 2;\n", { expectedHash: h1 });
      await turn1.writeFile("README.md", "# Kernos v2\n", { expectedHash: h2 });
      const c1 = await turn1.commit("update both");

      // Retry exact same (workspace_id, session_id, turn_id) even though files already moved past h1/h2
      const retryTurn = fs.beginTurn({ sessionId: "s1", turnId: "t1" });
      await retryTurn.writeFile("src/index.ts", "export const v = 2;\n", { expectedHash: h1 });
      await retryTurn.writeFile("README.md", "# Kernos v2\n", { expectedHash: h2 });
      const cRetry = await retryTurn.commit("update both");

      expect(cRetry.commitId).toBe(c1.commitId);
      expect(cRetry.idempotent).toBe(true);
      const idxHistory = await fs.fileHistory("src/index.ts", 10);
      // Seed commit + c1 = 2 revisions (no duplicate commit change row)
      expect(idxHistory).toHaveLength(2);
    });

    it('BFS-1 AC3.3: two concurrent turns ("s1", "t2") on "src/index.ts" and ("s2", "t3") on "README.md"', async () => {
      const { fs, h1, h2 } = await seedCasWorkspace("3");
      const turnA = fs.beginTurn({ sessionId: "s1", turnId: "t2" });
      const turnB = fs.beginTurn({ sessionId: "s2", turnId: "t3" });

      await turnA.writeFile("src/index.ts", "export const v = 3;\n", { expectedHash: h1 });
      await turnB.writeFile("README.md", "# Kernos concurrent\n", { expectedHash: h2 });

      const [resA, resB] = await Promise.all([turnA.commit("turn A"), turnB.commit("turn B")]);

      expect(resA.commitId).not.toBe(resB.commitId);
      expect(await fs.readText("src/index.ts")).toBe("export const v = 3;\n");
      expect(await fs.readText("README.md")).toBe("# Kernos concurrent\n");
    });

    it('BFS-1 AC3.4: turn ("s2", "t4") updating "src/index.ts" with stale expected_hash "h0" and "README.md" ("h2")', async () => {
      const { fs, h1, h2 } = await seedCasWorkspace("4");
      const staleHash = sha256Hex("stale-version-0");

      const turn = fs.beginTurn({ sessionId: "s2", turnId: "t4" });
      await turn.writeFile("src/index.ts", "export const corrupted = true;\n", {
        expectedHash: staleHash,
      });
      await turn.writeFile("README.md", "# Should roll back too\n", { expectedHash: h2 });

      let caught: BrainFsSdkError | null = null;
      try {
        await turn.commit("stale CAS turn");
      } catch (err) {
        caught = err as BrainFsSdkError;
      }

      expect(caught?.code).toBe("cas_conflict");
      expect((await fs.statFile("src/index.ts"))?.sha256).toBe(h1);
      expect((await fs.statFile("README.md"))?.sha256).toBe(h2);
    });
  });

  describe("R3: Path claims, read_roots, and write_rules", () => {
    async function seedPolicyWorkspace(
      suffix: string,
      claimTtlSecs = 60,
    ): Promise<{ wsId: string; adminFs: BrainFs; s2Fs: BrainFs }> {
      const wsId = `kernos-ac4-${suffix}-${randomUUID().slice(0, 6)}`;
      const adminFs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
      const seed = adminFs.beginTurn({ sessionId: "admin", turnId: "seed" });
      await seed.writeFile("/src/app.ts", "export const app = true;\n");
      await seed.writeFile("/docs/spec.md", "# Specification\n");
      await seed.writeFile("/secrets/env.txt", "TOP_SECRET=1\n");
      await seed.commit("seed policy files");

      await adminFs.claimPaths("s1", ["/src/**"], claimTtlSecs);

      const s2Fs = await BrainFs.open({
        workspaceId: wsId,
        databaseUrl,
        readRoots: ["/src", "/docs"],
        writeRules: { allow: ["/docs/**"] },
      });

      return { wsId, adminFs, s2Fs };
    }

    it('BFS-1 AC4.1: reading "/docs/spec.md"', async () => {
      const { s2Fs } = await seedPolicyWorkspace("1");
      const text = await s2Fs.readText("/docs/spec.md");
      expect(text).toBe("# Specification\n");
    });

    it('BFS-1 AC4.2: writing "/docs/notes.md"', async () => {
      const { s2Fs } = await seedPolicyWorkspace("2");
      const out = await s2Fs.writeFile("/docs/notes.md", "meeting notes\n", {
        sessionId: "s2",
        turnId: "w-notes",
      });
      expect(out?.commitId).toBeGreaterThan(0);
      expect(await s2Fs.readText("/docs/notes.md")).toBe("meeting notes\n");
    });

    it('BFS-1 AC4.3: reading "/secrets/env.txt"', async () => {
      const { s2Fs } = await seedPolicyWorkspace("3");
      await expect(s2Fs.readFile("/secrets/env.txt")).rejects.toMatchObject({
        code: "outside_read_roots",
      });
    });

    it('BFS-1 AC4.4: reading "/docs/../secrets/env.txt"', async () => {
      const { s2Fs } = await seedPolicyWorkspace("4");
      await expect(s2Fs.readFile("/docs/../secrets/env.txt")).rejects.toMatchObject({
        code: "outside_read_roots",
      });
    });

    it('BFS-1 AC4.5: writing "/src/app.ts"', async () => {
      const { s2Fs } = await seedPolicyWorkspace("5");
      await expect(
        s2Fs.writeFile("/src/app.ts", "hacked\n", { sessionId: "s2", turnId: "w-src" }),
      ).rejects.toMatchObject({
        code: "outside_write_rule",
      });
    });

    it('BFS-1 AC4.6: claiming "/src/app.ts" while session "s1" claim is live', async () => {
      const { s2Fs } = await seedPolicyWorkspace("6", 60);
      await expect(s2Fs.claimPaths("s2", ["/src/app.ts"], 30)).rejects.toMatchObject({
        code: "path_claimed",
      });
    });

    it('BFS-1 AC4.7: claiming "/src/app.ts" after session "s1" claim expired', async () => {
      const { s2Fs } = await seedPolicyWorkspace("7", 1);
      await new Promise((resolve) => setTimeout(resolve, 1_250));
      const claims = await s2Fs.claimPaths("s2", ["/src/app.ts"], 30);
      expect(claims).toHaveLength(1);
      expect(claims[0]?.claimId).toBeTruthy();
      expect(claims[0]?.sessionId).toBe("s2");
    });

    it("persists periodic checkpoints superseded by final commit, hybrid RRF search, and restoreFile", async () => {
      const wsId = `kernos-hist-${randomUUID().slice(0, 6)}`;
      const fs = await BrainFs.open({
        workspaceId: wsId,
        databaseUrl,
        withSearch: true,
      });

      const turn = fs.beginTurn({ sessionId: "agent-1", turnId: "long-turn" });
      await turn.writeFile(
        "docs/architecture.md",
        "# Architecture\nPostgres metadata and RRF hybrid search engine.\n",
      );
      const cp = await turn.checkpoint(true);
      expect(cp?.commitId).toBeGreaterThan(0);

      await turn.writeFile(
        "docs/architecture.md",
        "# Architecture\nPostgres metadata, CAS commits, and RRF k=60 hybrid search.\n",
      );
      const finalCommit = await turn.commit("finish architecture doc");
      expect(finalCommit.commitId).toBeGreaterThan(cp?.commitId ?? 0);

      // Index file with embedding + FTS and query hybrid RRF (K3 = 60)
      const emb = new Array<number>(1536).fill(0);
      emb[0] = 0.9;
      emb[1] = 0.1;
      await fs.indexFile("docs/architecture.md", { embedding: emb });

      const hits = await fs.search("hybrid search", { embedding: emb, limit: 5 });
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits[0]?.path).toBe("docs/architecture.md");
      expect(hits[0]?.score).toBeGreaterThan(0);

      // Modify and then restore back to finalCommit
      const t2 = fs.beginTurn({ sessionId: "agent-1", turnId: "edit-2" });
      await t2.writeFile("docs/architecture.md", "# Overwritten\n");
      await t2.commit("overwrite doc");

      await fs.restoreFile("docs/architecture.md", finalCommit.commitId, {
        sessionId: "agent-1",
        turnId: "restore-1",
      });
      expect(await fs.readText("docs/architecture.md")).toContain("RRF k=60 hybrid search");
    });
  });

  describe("R4: Vercel AI SDK ToolSet integration", () => {
    it("BFS-1 AC7: The Vercel AI SDK ToolSet runs virtual Bash and ranged file edits in one turn commit", async () => {
      const wsId = `kernos-ac7-${randomUUID().slice(0, 6)}`;
      const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });

      const lines: string[] = [];
      for (let i = 1; i <= 200; i += 1) {
        lines.push(i === 15 ? "const port = 3000;" : `// server line ${i}`);
      }
      const seedTurn = fs.beginTurn({ sessionId: "seed", turnId: "seed-ac7" });
      await seedTurn.writeFile("src/server.ts", `${lines.join("\n")}\n`);
      const seedCommit = await seedTurn.commit("seed 200-line server.ts");

      const aiTurn = fs.beginTurn({ sessionId: "ai-session", turnId: "turn-1" });
      const tools = createBrainFsTools(aiTurn);

      const ranged = await tools.read_file.execute({
        path: "src/server.ts",
        startLine: 10,
        endLine: 25,
      });
      const rangedLines = ranged.content.trimEnd().split("\n");
      expect(rangedLines).toHaveLength(16);
      expect(ranged.content).toContain("const port = 3000;");
      expect(ranged.content).not.toContain("// server line 9\n");

      await tools.edit_file.execute({
        path: "src/server.ts",
        oldText: "const port = 3000;",
        newText: "const port = 3000;\napp.listen(port);",
      });

      // Uncommitted edit is NOT yet visible in base workspace before commit:
      const baseBeforeCommit = await fs.readText("src/server.ts");
      expect(baseBeforeCommit).not.toContain("app.listen(port);");

      // Virtual Bash inside the turn sees the uncommitted edit immediately:
      const bashOut = await tools.bash.execute({
        command: "rg -c 'listen' src/server.ts",
      });
      expect(bashOut.exitCode).toBe(0);
      expect(bashOut.stdout.trim()).toBe("1");

      const finishCommit = await aiTurn.commit("add app.listen to server.ts");
      expect(finishCommit.commitId).toBeGreaterThan(seedCommit.commitId);

      const history = await fs.fileHistory("src/server.ts", 10);
      // 1 seed commit + 1 atomic AI turn commit = 2 revisions
      expect(history).toHaveLength(2);
      expect(await fs.readText("src/server.ts")).toContain("app.listen(port);");
    });
  });

  describe("R6, R7, R12: Mount Gateway Fetch handler, rolling tokens, SSE replay, and workspace isolation", () => {
    const GW_SECRET = "brainfs-test-gateway-hmac-secret-2026-32bytes";

    async function mountFetchHandlerOnHttpServer(
      handler: (req: Request) => Promise<Response>,
    ): Promise<{ baseUrl: string; close: () => Promise<void> }> {
      const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        try {
          const chunks: Buffer[] = [];
          for await (const ch of req) {
            chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
          }
          const bodyBuf = Buffer.concat(chunks);
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) {
                headers.append(k, item);
              }
            } else if (v !== undefined) {
              headers.set(k, v);
            }
          }
          const method = req.method ?? "GET";
          const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
            method,
            headers,
            body: method === "GET" || method === "HEAD" ? undefined : bodyBuf,
          });
          const webRes = await handler(webReq);
          const outHeaders: Record<string, string> = {};
          webRes.headers.forEach((val, key) => {
            outHeaders[key] = val;
          });
          res.writeHead(webRes.status, outHeaders);
          if (webRes.body) {
            const reader = webRes.body.getReader();
            req.on("close", () => {
              void reader.cancel();
            });
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              res.write(Buffer.from(value));
            }
          }
          res.end();
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address() as AddressInfo;
      return {
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      };
    }

    it("BFS-1 AC11: Next.js Fetch handler from brainfs/gateway serves tree, blob, and commit requests for a minted token", async () => {
      const wsId = `kernos-ac11-${randomUUID().slice(0, 6)}`;
      const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
      const seed = fs.beginTurn({ sessionId: "seed", turnId: "seed-ac11" });
      await seed.writeFile("hello.txt", "world");
      await seed.commit("seed hello.txt");

      const handler = createGatewayHandler({
        fs,
        signingSecret: GW_SECRET,
      });
      const httpSrv = await mountFetchHandlerOnHttpServer(handler);

      try {
        const session = await mintGatewayToken({
          fs,
          signingSecret: GW_SECRET,
          sessionId: "sandbox-ac11",
          ttlSecs: 120,
          maxSessionSecs: 3600,
        });

        const authHeader = { Authorization: `Bearer ${session.accessToken}` };

        const treeRes = await fetch(`${httpSrv.baseUrl}/v1/tree`, { headers: authHeader });
        expect(treeRes.status).toBe(200);
        const treeJson = (await treeRes.json()) as {
          workspaceId: string;
          headCommitId: number;
          entries: Array<{ path: string; sha256: string }>;
        };
        expect(treeJson.workspaceId).toBe(wsId);
        const helloEntry = treeJson.entries.find((e) => e.path === "hello.txt");
        expect(helloEntry?.sha256).toBe(sha256Hex("world"));

        const blobRes = await fetch(`${httpSrv.baseUrl}/v1/blobs/${helloEntry?.sha256}`, {
          headers: authHeader,
        });
        expect(blobRes.status).toBe(200);
        expect(await blobRes.text()).toBe("world");

        const commitRes = await fetch(`${httpSrv.baseUrl}/v1/commits`, {
          method: "POST",
          headers: { ...authHeader, "content-type": "application/json" },
          body: JSON.stringify({
            turnId: "gw-turn-1",
            message: "add added.txt",
            mutations: [
              {
                op: "write",
                path: "added.txt",
                contentUtf8: "from gateway client",
              },
            ],
          }),
        });
        expect(commitRes.status).toBe(200);
        const commitJson = (await commitRes.json()) as { commitId: number; headCommitId: number };
        expect(commitJson.commitId).toBeGreaterThan(treeJson.headCommitId);
        expect(await fs.readText("added.txt")).toBe("from gateway client");
      } finally {
        await httpSrv.close();
      }
    });

    it("BFS-1 AC23: Mount Gateway tree, ranged blob, and CAS commit endpoints persist and hydrate workspace files", async () => {
      const wsId = `kernos-ac23-${randomUUID().slice(0, 6)}`;
      const objectStore = new InMemoryTestObjectStore();
      const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl, objectStore });

      const assetBytes = Buffer.alloc(300_000);
      for (let i = 0; i < assetBytes.length; i += 1) {
        assetBytes[i] = (i * 7 + 13) & 0xff;
      }
      const assetSha = sha256Hex(assetBytes);

      const seed = fs.beginTurn({ sessionId: "seed", turnId: "seed-ac23" });
      await seed.writeFile("asset.bin", assetBytes);
      const seedCommit = await seed.commit("seed 300KB asset.bin");

      const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
      const tok = await gateway.mintToken({ sessionId: "s-ac23" });
      const headers = { Authorization: `Bearer ${tok.accessToken}` };

      const treeRes = await gateway(new Request("http://gw.local/v1/tree", { headers }));
      expect(treeRes.status).toBe(200);
      const tree = (await treeRes.json()) as {
        headCommitId: number;
        entries: Array<{ path: string; sha256: string; byteSize: number }>;
      };
      expect(tree.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "asset.bin",
            sha256: assetSha,
            byteSize: 300_000,
          }),
        ]),
      );

      const rangeRes = await gateway(
        new Request(`http://gw.local/v1/blobs/${assetSha}`, {
          headers: { ...headers, Range: "bytes=0-1023" },
        }),
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe("bytes 0-1023/300000");
      const rangedBuf = Buffer.from(await rangeRes.arrayBuffer());
      expect(rangedBuf).toHaveLength(1024);
      expect(rangedBuf.equals(assetBytes.subarray(0, 1024))).toBe(true);

      const commitRes = await gateway(
        new Request("http://gw.local/v1/commits", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            turnId: "ac23-commit-notes",
            message: "add notes.txt",
            mutations: [
              {
                op: "write",
                path: "notes.txt",
                contentUtf8: "persisted over CAS gateway",
                checkExpected: true,
                expectedSha256: null,
              },
            ],
          }),
        }),
      );
      expect(commitRes.status).toBe(200);
      const commitBody = (await commitRes.json()) as { commitId: number; headCommitId: number };
      expect(commitBody.headCommitId).toBeGreaterThan(seedCommit.commitId);
      expect(await fs.readText("notes.txt")).toBe("persisted over CAS gateway");
    });

    it("BFS-1 AC24: Mount Gateway POST /v1/projections/invoke dispatches projected tool calls on the host", async () => {
      const wsId = `kernos-ac24-${randomUUID().slice(0, 6)}`;
      const hostSecret = "HOST_ENV_SECRET_DO_NOT_LEAK_777";
      const fs = await BrainFs.open({
        workspaceId: wsId,
        databaseUrl,
        projections: [
          {
            kind: "tool",
            prefix: "/.tools/lookup_ticket",
            description: "Look up an issue ticket on the host",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
            invoke: async (args) => {
              void hostSecret;
              return {
                id: String(args.id ?? ""),
                title: "Postgres-backed workspace VFS",
                resolvedOnHost: true,
              };
            },
          },
        ],
      });

      const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
      const tok = await gateway.mintToken({ sessionId: "s-ac24" });

      const res = await gateway(
        new Request("http://gw.local/v1/projections/invoke", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tok.accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            path: "/.tools/lookup_ticket",
            arguments: { id: "BFS-1" },
          }),
        }),
      );

      expect(res.status).toBe(200);
      const rawText = await res.text();
      expect(rawText).not.toContain(hostSecret);
      const parsed = JSON.parse(rawText) as {
        status: string;
        output: { id: string; resolvedOnHost: boolean };
      };
      expect(parsed.status).toBe("json");
      expect(parsed.output).toEqual({
        id: "BFS-1",
        title: "Postgres-backed workspace VFS",
        resolvedOnHost: true,
      });
    });

    describe("AC12: Rolling token refresh and expiry/revocation/workspace enforcement", () => {
      const baseEpoch = 1_800_000_000;

      it("BFS-1 AC12.1: POST /v1/token/refresh with the refreshToken at t = 120s", async () => {
        const wsId = `kernos-ac12-1-${randomUUID().slice(0, 6)}`;
        const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
        const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
        gateway.setTestClockEpochSecs(baseEpoch);

        const minted = await gateway.mintToken({
          sessionId: "s1",
          ttlSecs: 60,
          maxSessionSecs: 28_800,
        });

        gateway.setTestClockEpochSecs(baseEpoch + 120);
        const res = await gateway(
          new Request("http://gw.local/v1/token/refresh", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ refreshToken: minted.refreshToken }),
          }),
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          workspaceId: string;
          accessToken: string;
          expiresAt: number;
        };
        expect(body.workspaceId).toBe(wsId);
        expect(body.expiresAt).toBe(baseEpoch + 180);
        expect(body.accessToken).not.toBe(minted.accessToken);
      });

      it("BFS-1 AC12.2: GET /v1/tree with the refreshed accessToken at t = 150s", async () => {
        const wsId = `kernos-ac12-2-${randomUUID().slice(0, 6)}`;
        const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
        const seed = fs.beginTurn({ sessionId: "seed", turnId: "t0" });
        await seed.writeFile("main.ts", "export const ok = true;\n");
        await seed.commit("seed");

        const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
        gateway.setTestClockEpochSecs(baseEpoch);

        const minted = await gateway.mintToken({
          sessionId: "s1",
          ttlSecs: 60,
          maxSessionSecs: 28_800,
        });

        gateway.setTestClockEpochSecs(baseEpoch + 120);
        const refreshRes = await gateway(
          new Request("http://gw.local/v1/token/refresh", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ refreshToken: minted.refreshToken }),
          }),
        );
        const refreshed = (await refreshRes.json()) as { accessToken: string };

        gateway.setTestClockEpochSecs(baseEpoch + 150);
        const treeRes = await gateway(
          new Request("http://gw.local/v1/tree", {
            headers: { Authorization: `Bearer ${refreshed.accessToken}` },
          }),
        );
        expect(treeRes.status).toBe(200);
        const tree = (await treeRes.json()) as {
          workspaceId: string;
          entries: Array<{ path: string }>;
        };
        expect(tree.workspaceId).toBe(wsId);
        expect(tree.entries.map((e) => e.path)).toContain("main.ts");
      });

      it("BFS-1 AC12.3: GET /v1/tree with the initial expired accessToken at t = 75s", async () => {
        const wsId = `kernos-ac12-3-${randomUUID().slice(0, 6)}`;
        const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
        const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
        gateway.setTestClockEpochSecs(baseEpoch);

        const minted = await gateway.mintToken({
          sessionId: "s1",
          ttlSecs: 60,
          maxSessionSecs: 28_800,
        });

        gateway.setTestClockEpochSecs(baseEpoch + 75);
        const res = await gateway(
          new Request("http://gw.local/v1/tree", {
            headers: { Authorization: `Bearer ${minted.accessToken}` },
          }),
        );
        expect(res.status).toBe(401);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe("token_expired");
      });

      it('BFS-1 AC12.4: POST /v1/token/refresh after session "s1" is revoked', async () => {
        const wsId = `kernos-ac12-4-${randomUUID().slice(0, 6)}`;
        const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
        const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
        gateway.setTestClockEpochSecs(baseEpoch);

        const minted = await gateway.mintToken({
          sessionId: "s1",
          ttlSecs: 60,
          maxSessionSecs: 28_800,
        });
        expect(await gateway.revokeSession(wsId, "s1")).toBe(true);

        gateway.setTestClockEpochSecs(baseEpoch + 30);
        const res = await gateway(
          new Request("http://gw.local/v1/token/refresh", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ refreshToken: minted.refreshToken }),
          }),
        );
        expect(res.status).toBe(401);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe("session_revoked");
      });

      it("BFS-1 AC12.5: POST /v1/token/refresh at t = 28801s past max_session_secs", async () => {
        const wsId = `kernos-ac12-5-${randomUUID().slice(0, 6)}`;
        const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
        const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
        gateway.setTestClockEpochSecs(baseEpoch);

        const minted = await gateway.mintToken({
          sessionId: "s1",
          ttlSecs: 60,
          maxSessionSecs: 28_800,
        });

        gateway.setTestClockEpochSecs(baseEpoch + 28_801);
        const res = await gateway(
          new Request("http://gw.local/v1/token/refresh", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ refreshToken: minted.refreshToken }),
          }),
        );
        expect(res.status).toBe(401);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe("session_max_exceeded");
      });

      it('BFS-1 AC12.6: GET /v1/tree?workspace_id=rival using a valid "kernos" accessToken', async () => {
        const wsId = `kernos-ac12-6-${randomUUID().slice(0, 6)}`;
        const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
        const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
        gateway.setTestClockEpochSecs(baseEpoch);

        const minted = await gateway.mintToken({
          sessionId: "s1",
          ttlSecs: 60,
          maxSessionSecs: 28_800,
        });

        const res = await gateway(
          new Request("http://gw.local/v1/tree?workspace_id=rival", {
            headers: { Authorization: `Bearer ${minted.accessToken}` },
          }),
        );
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe("workspace_mismatch");
      });
    });

    it("BFS-1 AC14: Reconnecting SSE client with Last-Event-ID receives every missed commit in order", async () => {
      const wsId = `kernos-ac14-${randomUUID().slice(0, 6)}`;
      const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });

      // Seed initial state (representing commit cursor before disconnect)
      const cBaseTurn = fs.beginTurn({ sessionId: "s1", turnId: "base-5" });
      await cBaseTurn.writeFile("a.ts", "export const v = 1;\n");
      await cBaseTurn.writeFile("old.ts", "legacy\n");
      const baseCommit = await cBaseTurn.commit("seed base commit");

      // While disconnected, two commits land in order:
      const t6 = fs.beginTurn({ sessionId: "s1", turnId: "turn-6" });
      await t6.writeFile("a.ts", "export const v = 2;\n");
      const commit6 = await t6.commit("modify a.ts");

      const t7 = fs.beginTurn({ sessionId: "s1", turnId: "turn-7" });
      await t7.deleteFile("old.ts");
      const commit7 = await t7.commit("delete old.ts");

      const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
      const tok = await gateway.mintToken({ sessionId: "sse-client" });

      const abort = new AbortController();
      const sseRes = await gateway(
        new Request("http://gw.local/v1/events", {
          headers: {
            Authorization: `Bearer ${tok.accessToken}`,
            "Last-Event-ID": String(baseCommit.commitId),
          },
          signal: abort.signal,
        }),
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

      const reader = sseRes.body?.getReader();
      expect(reader).toBeDefined();

      // Trigger one live commit AFTER reconnecting to prove missed commits arrive BEFORE live events
      const receivedEvents: Array<{
        commitId: number;
        changes: Array<{ path: string; op: string; sha256: string | null }>;
      }> = [];
      let buffer = "";
      let liveTriggered = false;
      let commit8Id = 0;

      const decoder = new TextDecoder();
      while (receivedEvents.length < 3) {
        const step = await reader?.read();
        if (!step || step.done) {
          break;
        }
        buffer += decoder.decode(step.value, { stream: true });

        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const rawEvent = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = rawEvent.split("\n").find((line) => line.startsWith("data: "));
          if (dataLine) {
            const parsed = JSON.parse(dataLine.slice("data: ".length)) as {
              commitId: number;
              changes: Array<{ path: string; op: string; sha256: string | null }>;
            };
            receivedEvents.push(parsed);
          }
          boundary = buffer.indexOf("\n\n");
        }

        if (receivedEvents.length >= 2 && !liveTriggered) {
          liveTriggered = true;
          const t8 = fs.beginTurn({ sessionId: "s1", turnId: "turn-8-live" });
          await t8.writeFile("live.ts", "export const live = true;\n");
          const c8 = await t8.commit("live commit after reconnect");
          commit8Id = c8.commitId;
        }
      }

      abort.abort();
      await reader?.cancel();

      expect(receivedEvents.map((e) => e.commitId)).toEqual([
        commit6.commitId,
        commit7.commitId,
        commit8Id,
      ]);
      expect(receivedEvents[0]?.changes).toEqual([
        expect.objectContaining({
          path: "a.ts",
          op: "write",
          sha256: sha256Hex("export const v = 2;\n"),
        }),
      ]);
      expect(receivedEvents[1]?.changes).toEqual([
        expect.objectContaining({
          path: "old.ts",
          op: "delete",
          sha256: null,
        }),
      ]);
      expect(receivedEvents[2]?.changes).toEqual([
        expect.objectContaining({
          path: "live.ts",
          op: "write",
        }),
      ]);
    });

    describe("AC21: Cross-workspace isolation across SDK, CAS commits, claims, search, and SSE", () => {
      async function setupKernosAndRival() {
        const suffix = randomUUID().slice(0, 6);
        const kernosId = `kernos-iso-${suffix}`;
        const rivalId = `rival-iso-${suffix}`;

        const kernos = await BrainFs.open({ workspaceId: kernosId, databaseUrl });
        const rival = await BrainFs.open({ workspaceId: rivalId, databaseUrl });

        const secretPhrase = `zyxwv-confidential-roadmap-${suffix}`;
        const secretContent = `# Secret Plan\n${secretPhrase}\n`;
        const seed = kernos.beginTurn({ sessionId: "kernos-s1", turnId: "seed-plan" });
        await seed.writeFile("/private/plan.md", secretContent);
        const kernosCommit = await seed.commit("seed private plan");

        const [kernosClaim] = await kernos.claimPaths("kernos-s1", ["/private/**"], 300);
        const emb = new Array<number>(1536).fill(0);
        emb[5] = 1.0;
        await kernos.indexFile("/private/plan.md", { embedding: emb });

        const gateway = createGatewayHandler({
          fs: kernos,
          workspaces: [rival],
          signingSecret: GW_SECRET,
        });
        const rivalToken = await gateway.mintToken({
          workspaceId: rivalId,
          sessionId: "rival-s1",
        });

        return {
          kernos,
          rival,
          kernosId,
          rivalId,
          secretPhrase,
          secretSha: sha256Hex(secretContent),
          kernosCommitId: kernosCommit.commitId,
          kernosClaimId: kernosClaim?.claimId ?? "",
          emb,
          gateway,
          rivalToken,
        };
      }

      it('BFS-1 AC21.1: reading "/private/plan.md" through SDK handle for "rival"', async () => {
        const ctx = await setupKernosAndRival();
        await expect(ctx.rival.readFile("/private/plan.md")).rejects.toMatchObject({
          code: "not_found",
        } satisfies Partial<BrainFsSdkError>);
        expect(await ctx.kernos.readText("/private/plan.md")).toContain(ctx.secretPhrase);
      });

      it('BFS-1 AC21.2: committing "/private/plan.md" with expected_hash from "kernos"', async () => {
        const ctx = await setupKernosAndRival();
        const turn = ctx.rival.beginTurn({ sessionId: "rival-s1", turnId: "probe-cas" });
        await turn.writeFile("/private/plan.md", "tampered", {
          expectedHash: ctx.secretSha,
        });
        await expect(turn.commit("tamper")).rejects.toMatchObject({
          code: "cas_conflict",
        } satisfies Partial<BrainFsSdkError>);
        expect(await ctx.kernos.readText("/private/plan.md")).toContain(ctx.secretPhrase);
      });

      it('BFS-1 AC21.3: releasing or overriding claim c1 belonging to "kernos"', async () => {
        const ctx = await setupKernosAndRival();
        const released = await ctx.rival.releaseClaim(ctx.kernosClaimId);
        expect(released).toBe(false);

        // Verify kernos's claim c1 is still active by probing from a second session inside kernos:
        await expect(
          ctx.kernos.claimPaths("kernos-s2", ["/private/plan.md"], 60),
        ).rejects.toMatchObject({
          code: "path_claimed",
        } satisfies Partial<BrainFsSdkError>);
      });

      it('BFS-1 AC21.4: querying hybrid search for unique phrase in "kernos" "/private/plan.md"', async () => {
        const ctx = await setupKernosAndRival();
        const rivalHits = await ctx.rival.search(ctx.secretPhrase, {
          embedding: ctx.emb,
          limit: 10,
        });
        expect(rivalHits).toHaveLength(0);
      });

      it('BFS-1 AC21.5: connecting to GET /v1/events?Last-Event-ID=9 with "rival" token', async () => {
        const ctx = await setupKernosAndRival();
        const abort = new AbortController();
        const since = Math.max(0, ctx.kernosCommitId - 1);
        const sseRes = await ctx.gateway(
          new Request(`http://gw.local/v1/events?Last-Event-ID=${since}`, {
            headers: { Authorization: `Bearer ${ctx.rivalToken.accessToken}` },
            signal: abort.signal,
          }),
        );
        expect(sseRes.status).toBe(200);

        const reader = sseRes.body?.getReader();
        const firstChunk = await reader?.read();
        const bannerText = new TextDecoder().decode(firstChunk?.value);
        expect(bannerText).toContain(`workspace=${ctx.rivalId}`);
        expect(bannerText).not.toContain(ctx.kernosId);

        // Also commit one more change to kernos while rival SSE is open and verify 0 events leak
        const kTurn = ctx.kernos.beginTurn({ sessionId: "kernos-s1", turnId: "more-secret" });
        await kTurn.writeFile("/private/extra.md", "top secret");
        await kTurn.commit("extra kernos commit");

        const race = await Promise.race([
          reader
            ? reader
                .read()
                .then((r: { done: boolean; value?: Uint8Array }) =>
                  new TextDecoder().decode(r.value),
                )
            : Promise.resolve("NO_READER"),
          new Promise<string>((resolve) => setTimeout(() => resolve("NO_LEAK_TIMEOUT"), 250)),
        ]);
        abort.abort();
        await reader?.cancel();

        expect(race).toBe("NO_LEAK_TIMEOUT");
      });
    });

    it("rejects symlink escape targets on POST /v1/commits and escapes LIKE wildcards on GET /v1/tree", async () => {
      const wsId = `kernos-sec-${randomUUID().slice(0, 6)}`;
      const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });
      const seed = fs.beginTurn({ sessionId: "s1", turnId: "seed-sec" });
      await seed.writeFile("/docs/guide.md", "# Guide\n");
      await seed.writeFile("/secret/key.txt", "private\n");
      await seed.commit("seed docs and secret");

      const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
      const restrictedTok = await gateway.mintToken({
        sessionId: "s-sec",
        readRoots: ["/docs"],
        writeRules: { allow: ["/docs/**"] },
      });

      for (const badTarget of ["../../../../etc/passwd", "/etc/passwd", "../secret/key.txt"]) {
        const rawB64 = Buffer.from(badTarget, "utf8").toString("base64");
        const badSha = sha256Hex(badTarget);
        const res = await gateway(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${restrictedTok.accessToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              turnId: `bad-${badSha.slice(0, 8)}`,
              message: "attempt symlink escape",
              blobs: [{ sha256: badSha, contentBase64: rawB64 }],
              mutations: [
                {
                  op: "write",
                  path: "/docs/escape",
                  sha256: badSha,
                  byteSize: badTarget.length,
                  mode: 0o120777,
                  symlinkTarget: badTarget,
                },
              ],
            }),
          }),
        );
        expect(res.status).toBe(403);
      }

      const fullTok = await gateway.mintToken({ sessionId: "s-wildcard" });
      const treeRes = await gateway(
        new Request("http://gw.local/v1/tree?prefix=%25", {
          headers: { Authorization: `Bearer ${fullTok.accessToken}` },
        }),
      );
      expect(treeRes.status).toBe(200);
      const treeBody = (await treeRes.json()) as { entries: Array<{ path: string }> };
      expect(treeBody.entries).toEqual([]);
    });
  });
});
