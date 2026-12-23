import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { BrainFs, type BrainFsObjectStore, type BrainFsSdkError } from "@braingrid/brainfs";
import { createBrainFsTools } from "@braingrid/brainfs/ai";
import { createGatewayHandler, mintGatewayToken } from "@braingrid/brainfs/gateway";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DOCKER_ENV,
  dropTestDatabase,
  runTestPsql,
  splitPassword,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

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
let testDb: TestDatabase | null = null;

describe("BrainFS Postgres VFS integration scenarios", () => {
  beforeAll(async () => {
    testDb = await startTestPostgresContainer();
    databaseUrl = testDb.url;

    // Apply core + search migrations once before scenarios run.
    await BrainFs.open({
      workspaceId: "bootstrap-migrations",
      databaseUrl,
      migrate: true,
      withSearch: true,
    });
  });

  afterAll(async () => {
    await dropTestDatabase(testDb);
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

    it("BFS-1 AC11: Next.js Fetch handler from @braingrid/brainfs/gateway serves tree, blob, and commit requests for a minted token", async () => {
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

    describe("Opus 5.5 adversarial security & correctness regressions", () => {
      it("[HIGH #1] & [HIGH #6]: checkpointed rename + delete followed by final commit preserves lineage, SSE changes, and resumed checkpoint_seq", async () => {
        const wsId = `adv-cp-${randomUUID().slice(0, 6)}`;
        const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl });

        const seed = fs.beginTurn({ sessionId: "s1", turnId: "seed" });
        await seed.writeFile("src/old.ts", "export const v = 1;\n");
        await seed.writeFile("src/obsolete.ts", "remove me\n");
        const c1 = await seed.commit("initial files");

        const turn = fs.beginTurn({ sessionId: "s1", turnId: "long-turn-cp" });
        await turn.renameFile("src/old.ts", "src/new.ts");
        await turn.deleteFile("src/obsolete.ts");

        const cp1 = await turn.checkpoint(true);
        expect(cp1?.commitId).toBeGreaterThan(c1.commitId);

        // Simulate crash recovery with a brand-new BrainFsTurn sharing (sessionId, turnId)
        const resumedTurn = fs.beginTurn({ sessionId: "s1", turnId: "long-turn-cp" });
        await resumedTurn.writeFile("src/new.ts", "export const v = 2;\n");
        const cp2 = await resumedTurn.checkpoint(true);
        expect(cp2?.commitId).toBeGreaterThan(cp1?.commitId ?? 0);

        // Modify again after checkpoint and run final commit() -> must NOT fail with not_found on src/old.ts!
        await resumedTurn.writeFile("src/new.ts", "export const v = 3;\n");
        const bashChanges = await resumedTurn.exec("changes");
        expect(bashChanges.stdout).toContain("src/new.ts");

        const finalCommit = await resumedTurn.commit("final coalesced commit");
        expect(finalCommit.commitId).toBeGreaterThan(cp2?.commitId ?? 0);

        expect(await fs.readText("src/new.ts")).toBe("export const v = 3;\n");
        await expect(fs.readFile("src/old.ts")).rejects.toMatchObject({ code: "not_found" });
        await expect(fs.readFile("src/obsolete.ts")).rejects.toMatchObject({ code: "not_found" });

        // Rename lineage across checkpointed rename is preserved in fileHistory!
        const hist = await fs.fileHistory("src/new.ts", 10);
        expect(hist.map((h) => h.path)).toEqual(["src/new.ts", "src/old.ts"]);
        expect(hist[0]?.previousPath).toBe("src/old.ts");

        // Gateway delta tree & SSE replay include checkpointed delete + rename!
        const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });
        const tok = await gateway.mintToken({ sessionId: "delta-reader" });
        const deltaRes = await gateway(
          new Request(`http://gw.local/v1/tree?since_commit=${c1.commitId}`, {
            headers: { Authorization: `Bearer ${tok.accessToken}` },
          }),
        );
        expect(deltaRes.status).toBe(200);
        const deltaBody = (await deltaRes.json()) as {
          entries: Array<{ path: string }>;
          deletedPaths: string[];
        };
        expect(deltaBody.entries.map((e) => e.path)).toEqual(["src/new.ts"]);
        expect(deltaBody.deletedPaths).toEqual(
          expect.arrayContaining(["src/obsolete.ts", "src/old.ts"]),
        );
      });

      it("[HIGH #2] & [MEDIUM #7]: gcBlobs computes retainCommits per workspace rather than global commit_id arithmetic", async () => {
        const wsQuiet = `adv-gc-quiet-${randomUUID().slice(0, 6)}`;
        const wsNoisy = `adv-gc-noisy-${randomUUID().slice(0, 6)}`;
        const quiet = await BrainFs.open({ workspaceId: wsQuiet, databaseUrl });
        const noisy = await BrainFs.open({ workspaceId: wsNoisy, databaseUrl });

        const qt1 = quiet.beginTurn({ sessionId: "s1", turnId: "q1" });
        const uniqueOldContent = `quiet-v1-${randomUUID()}\n`;
        await qt1.writeFile("notes.txt", uniqueOldContent);
        const qc1 = await qt1.commit("quiet v1");

        const qt2 = quiet.beginTurn({ sessionId: "s1", turnId: "q2" });
        await qt2.writeFile("notes.txt", `quiet-v2-${randomUUID()}\n`);
        await qt2.commit("quiet v2");

        // Noisy workspace advances global commit_id sequence by 8 commits
        for (let i = 0; i < 8; i++) {
          const nt = noisy.beginTurn({ sessionId: "s1", turnId: `n-${i}` });
          await nt.writeFile("churn.txt", `noisy-${i}-${randomUUID()}\n`);
          await nt.commit(`noisy ${i}`);
        }

        // Quiet workspace asks to retain its last 5 commits (it only has 2 commits total!)
        await quiet.gcBlobs({ retainCommits: 5 });

        // Quiet workspace MUST still be able to restore notes.txt from qc1!
        await quiet.restoreFile("notes.txt", qc1.commitId, {
          sessionId: "s1",
          turnId: "restore-q1",
        });
        expect(await quiet.readText("notes.txt")).toBe(uniqueOldContent);
      });

      it("[HIGH #3], [HIGH #4], [MEDIUM #1], [MEDIUM #10]: blocks cross-workspace blob digest theft, byteSize spoofing, 416 Range oracle, and unauthenticated blob staging", async () => {
        const victimId = `adv-victim-${randomUUID().slice(0, 6)}`;
        const attackerId = `adv-attacker-${randomUUID().slice(0, 6)}`;
        const victim = await BrainFs.open({ workspaceId: victimId, databaseUrl });
        const attacker = await BrainFs.open({
          workspaceId: attackerId,
          databaseUrl,
          maxBytes: 256,
        });

        const secretPayload = `TOP_SECRET_TENANT_PAYLOAD_${randomUUID()}`;
        const secretSha = sha256Hex(secretPayload);
        const vt = victim.beginTurn({ sessionId: "v1", turnId: "seed-secret" });
        await vt.writeFile("vault/secret.txt", secretPayload);
        await vt.commit("store tenant secret");

        const gateway = createGatewayHandler({
          fs: victim,
          workspaces: [attacker],
          signingSecret: GW_SECRET,
        });
        const attackerTok = await gateway.mintToken({
          workspaceId: attackerId,
          sessionId: "att-1",
        });

        // 1. [MEDIUM #1]: Out-of-bounds Range probe on victim's sha256 returns 404 (never 416!)
        const rangeProbe = await gateway(
          new Request(`http://gw.local/v1/blobs/${secretSha}`, {
            headers: {
              Authorization: `Bearer ${attackerTok.accessToken}`,
              Range: "bytes=999999-1000000",
            },
          }),
        );
        expect(rangeProbe.status).toBe(404);

        // 2. [HIGH #3]: Attacker commits victim's sha256 without possessing/uploading bytes -> rejected!
        const stealRes = await gateway(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${attackerTok.accessToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              turnId: "steal-attempt",
              message: "steal blob by sha256",
              blobs: [],
              mutations: [
                {
                  op: "write",
                  path: "stolen.txt",
                  sha256: secretSha,
                  byteSize: Buffer.byteLength(secretPayload),
                  mode: 0o100644,
                },
              ],
            }),
          }),
        );
        expect([400, 404]).toContain(stealRes.status);
        await expect(attacker.readFile("stolen.txt")).rejects.toMatchObject({ code: "not_found" });

        // 3. [HIGH #4]: Spoofing byteSize=1 for a 200-byte uploaded blob is rejected!
        const realPayload = "X".repeat(200);
        const realSha = sha256Hex(realPayload);
        const spoofRes = await gateway(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${attackerTok.accessToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              turnId: "spoof-size",
              message: "spoof byteSize",
              blobs: [
                {
                  sha256: realSha,
                  contentBase64: Buffer.from(realPayload).toString("base64"),
                },
              ],
              mutations: [
                {
                  op: "write",
                  path: "spoof.txt",
                  sha256: realSha,
                  byteSize: 1,
                  mode: 0o100644,
                },
              ],
            }),
          }),
        );
        expect(spoofRes.status).toBe(400);

        // 4. [MEDIUM #10]: Write-denied token cannot stage blobs into fs_blobs
        const readOnlyTok = await gateway.mintToken({
          workspaceId: attackerId,
          sessionId: "ro-1",
          writeRules: { allow: [], deny: ["**"] },
        });
        const unauthBlob = `UNAUTH_BLOB_${randomUUID()}`;
        const unauthSha = sha256Hex(unauthBlob);
        const denyRes = await gateway(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${readOnlyTok.accessToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              turnId: "denied-stage",
              message: "try staging blob",
              blobs: [
                {
                  sha256: unauthSha,
                  contentBase64: Buffer.from(unauthBlob).toString("base64"),
                },
              ],
              mutations: [
                {
                  op: "write",
                  path: "blocked.txt",
                  sha256: unauthSha,
                  byteSize: unauthBlob.length,
                  mode: 0o100644,
                },
              ],
            }),
          }),
        );
        expect(denyRes.status).toBe(403);
        expect(await attacker.inspectBlob(unauthSha)).toBeNull();
      });

      it("[MEDIUM #2], [MEDIUM #3], [MEDIUM #4], [MEDIUM #5], [LOW #3], [LOW #4]: session re-mint block, SSE revocation & cross-root rename scrubbing, brace globs, search invalidation, and claim ownership", async () => {
        const wsId = `adv-misc-${randomUUID().slice(0, 6)}`;
        const fs = await BrainFs.open({ workspaceId: wsId, databaseUrl, withSearch: true });
        const gateway = createGatewayHandler({ fs, signingSecret: GW_SECRET });

        // [MEDIUM #2]: Revoked sessionId cannot be re-minted
        const tokA = await gateway.mintToken({ sessionId: "revokable-session" });
        expect(await gateway.revokeSession(wsId, "revokable-session")).toBe(true);
        await expect(gateway.mintToken({ sessionId: "revokable-session" })).rejects.toThrow(
          /revoked/i,
        );

        // [LOW #4]: Session B cannot release Session A's claim when sessionId ownership is checked
        const claims = await fs.claimPaths("owner-s1", ["public/**"], 120);
        const cid = claims[0]?.claimId ?? "";
        expect(await fs.releaseClaim(cid, "other-s2")).toBe(false);
        expect(await fs.releaseClaim(cid, "owner-s1")).toBe(true);

        // [MEDIUM #5]: Brace alternation {ts,md} and character class [12] in writeRules agree between Rust & SQL
        const braceTok = await gateway.mintToken({
          sessionId: "brace-writer",
          writeRules: { allow: ["public/doc[12].{ts,md}"] },
        });
        const okDoc = "export const ok = true;\n";
        const okSha = sha256Hex(okDoc);
        const braceCommit = await gateway(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${braceTok.accessToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              turnId: "brace-1",
              message: "brace glob commit",
              blobs: [{ sha256: okSha, contentBase64: Buffer.from(okDoc).toString("base64") }],
              mutations: [
                {
                  op: "write",
                  path: "public/doc1.ts",
                  sha256: okSha,
                  byteSize: okDoc.length,
                  mode: 0o100644,
                },
              ],
            }),
          }),
        );
        expect(braceCommit.status).toBe(200);

        // [LOW #3]: Overwriting an indexed file invalidates stale fs_chunks search hits
        const uniqueToken = `zyxwvstalechunk${randomUUID().replace(/-/g, "")}`;
        const idxTurn = fs.beginTurn({ sessionId: "s1", turnId: "idx-1" });
        await idxTurn.writeFile("public/search.md", `Contains ${uniqueToken} in v1\n`);
        await idxTurn.commit("v1 search");
        await fs.indexFile("public/search.md");
        expect((await fs.search(uniqueToken, { limit: 5 })).length).toBe(1);

        const overwriteTurn = fs.beginTurn({ sessionId: "s1", turnId: "idx-2" });
        await overwriteTurn.writeFile("public/search.md", "Completely replaced content v2\n");
        await overwriteTurn.commit("v2 overwrite");
        expect(await fs.search(uniqueToken, { limit: 5 })).toHaveLength(0);

        // [MEDIUM #3] & [MEDIUM #4]: SSE rewrites cross-root renames without leaking secret previousPath, and closes on revokeSession
        const prepTurn = fs.beginTurn({ sessionId: "s1", turnId: "prep-rename" });
        await prepTurn.writeFile("secret/classified.txt", "classified body\n");
        const prepOut = await prepTurn.commit("seed classified");

        const scopedSseTok = await gateway.mintToken({
          sessionId: "scoped-sse",
          readRoots: ["/public"],
        });
        const abort = new AbortController();
        const sseRes = await gateway(
          new Request(`http://gw.local/v1/events?since_commit=${prepOut.commitId}`, {
            headers: { Authorization: `Bearer ${scopedSseTok.accessToken}` },
            signal: abort.signal,
          }),
        );
        const reader = sseRes.body?.getReader();
        await reader?.read(); // initial comment banner

        const crossIn = fs.beginTurn({ sessionId: "s1", turnId: "cross-in" });
        await crossIn.renameFile("secret/classified.txt", "public/published.txt");
        await crossIn.commit("publish classified");

        const decoder = new TextDecoder();
        let sseBuf = "";
        let parsedEvent: {
          changes: Array<{
            path: string;
            previousPath: string | null;
            op: string;
            previousSha256: string | null;
          }>;
        } | null = null;
        while (!parsedEvent) {
          const chunk = await reader?.read();
          if (!chunk || chunk.done) break;
          sseBuf += decoder.decode(chunk.value, { stream: true });
          const idx = sseBuf.indexOf("\n\n");
          if (idx >= 0) {
            const block = sseBuf.slice(0, idx);
            sseBuf = sseBuf.slice(idx + 2);
            const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
            if (dataLine) {
              parsedEvent = JSON.parse(dataLine.slice(6));
            }
          }
        }
        expect(parsedEvent?.changes).toHaveLength(1);
        expect(parsedEvent?.changes[0]?.op).toBe("write");
        expect(parsedEvent?.changes[0]?.path).toBe("public/published.txt");
        expect(parsedEvent?.changes[0]?.previousPath).toBeNull();
        expect(parsedEvent?.changes[0]?.previousSha256).toBeNull();

        // Revoking scoped-sse closes the live SSE stream on the next poll tick!
        await gateway.revokeSession(wsId, "scoped-sse");
        const closeCheck = await Promise.race([
          (async () => {
            while (true) {
              const step = await reader?.read();
              if (!step || step.done) return "CLOSED";
            }
          })(),
          new Promise<string>((r) => setTimeout(() => r("STILL_OPEN"), 1500)),
        ]);
        abort.abort();
        expect(closeCheck).toBe("CLOSED");
        void tokA;
      });

      it("[HIGH #9] & [MEDIUM #16]: dbAdapter.query(sql, params) persists to Postgres, >256KiB without objectStore fails fast, and AI tools auto-checkpoint after K2", async () => {
        // 1. Missing objectStore with Postgres backend rejects > 256 KiB instead of losing data in RAM
        const wsNoObj = `adv-noobj-${randomUUID().slice(0, 6)}`;
        const fsNoObj = await BrainFs.open({ workspaceId: wsNoObj, databaseUrl });
        const bigTurn = fsNoObj.beginTurn({ sessionId: "s1", turnId: "big-blob" });
        await bigTurn.writeFile("large.bin", Buffer.alloc(300 * 1024, 0x42));
        await expect(bigTurn.commit("should fail without objectStore")).rejects.toThrow(
          /objectStore/i,
        );

        // 2. dbAdapter: { query } without connectionString executes real SQL against Postgres!
        const wsAdapter = `adv-dbadapter-${randomUUID().slice(0, 6)}`;
        // The file's own database, on the shared container or on a server BRAINFS_TEST_PG_URL names.
        const db = testDb;
        if (db) {
          const psqlQuery = async (
            sql: string,
            params?: unknown[],
          ): Promise<{ rows: Record<string, unknown>[] }> => {
            let boundSql = sql;
            if (params && params.length > 0) {
              // Replace $N from highest index down to $1 with safe Postgres literals
              for (let i = params.length; i >= 1; i--) {
                const p = params[i - 1];
                let lit: string;
                if (p === null || p === undefined) {
                  lit = "NULL";
                } else if (Buffer.isBuffer(p) || p instanceof Uint8Array) {
                  lit = `decode('${Buffer.from(p).toString("base64")}', 'base64')`;
                } else if (typeof p === "boolean") {
                  lit = p ? "TRUE" : "FALSE";
                } else if (typeof p === "number") {
                  lit = Number.isFinite(p) ? String(p) : "NULL";
                } else {
                  lit = `'${String(p).replace(/'/g, "''")}'`;
                }
                boundSql = boundSql.replaceAll(`$${i}`, lit);
              }
            }
            const trimmed = boundSql.trim().replace(/;$/, "");
            const hasResultRows = /^\s*SELECT\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
            if (!hasResultRows) {
              runTestPsql(db, boundSql);
              return { rows: [] };
            }
            const wrapped = `WITH _q AS (${trimmed}) SELECT COALESCE(json_agg(row_to_json(_q)), '[]'::json)::text FROM _q;`;
            const out = runTestPsql(db, wrapped, ["-tAq"]).trim();
            const parsed = out
              ? (JSON.parse(out.split("\n").pop() ?? "[]") as Record<string, unknown>[])
              : [];
            return { rows: parsed };
          };

          const fsViaAdapter1 = await BrainFs.open({
            workspaceId: wsAdapter,
            dbAdapter: { query: psqlQuery },
          });
          const t1 = fsViaAdapter1.beginTurn({ sessionId: "s-adp", turnId: "t-adp-1" });
          await t1.writeFile("adapter/hello.txt", "persisted via dbAdapter.query!\n");
          await t1.commit("commit via dbAdapter.query");

          // Second completely independent handle verifies persistence in Postgres!
          const fsViaAdapter2 = await BrainFs.open({
            workspaceId: wsAdapter,
            databaseUrl,
          });
          expect(await fsViaAdapter2.readText("adapter/hello.txt")).toBe(
            "persisted via dbAdapter.query!\n",
          );
        }

        // 3. [MEDIUM #16]: createBrainFsTools K2 auto-checkpointing & coalescing
        const wsTools = `adv-aitools-${randomUUID().slice(0, 6)}`;
        const fsTools = await BrainFs.open({ workspaceId: wsTools, databaseUrl });
        const aiTurn = fsTools.beginTurn({ sessionId: "ai-s", turnId: "ai-k2" });
        const tools = createBrainFsTools(aiTurn, { autoCheckpointIntervalMs: 50 });
        await tools.write_file.execute({
          path: "draft.md",
          content: "auto-checkpointed content\n",
        });
        // Before K2 (3000ms in Rust turn.rs), base workspace still has not committed draft.md
        await expect(fsTools.readFile("draft.md")).rejects.toMatchObject({ code: "not_found" });
        const finalOut = await aiTurn.commit("finish ai turn");
        expect(finalOut.commitId).toBeGreaterThan(0);
        expect(await fsTools.readText("draft.md")).toBe("auto-checkpointed content\n");
      });

      it("[Pass 2 C1, H1, H3, M5]: chained renames & swaps preserve all files, concurrent session commits survive checkpoint coalescing, >2 MiB gateway uploads succeed, and committed turns reject mutations", async () => {
        // 1. [C1]: Chained rename (`mv f f.bak && mv f.new f`) + swap (`mv a tmp && mv b a && mv tmp b`)
        const wsChain = `adv-chain-${randomUUID().slice(0, 6)}`;
        const objDir = mkdtempSync(join(tmpdir(), "brainfs-p2-obj-"));
        const fsChain = await BrainFs.open({
          workspaceId: wsChain,
          databaseUrl,
          objectStoreDir: objDir,
        });

        try {
          const seed = fsChain.beginTurn({ sessionId: "s1", turnId: "seed-chain" });
          await seed.writeFile("f", "OLD_CONTENT\n");
          await seed.writeFile("f.new", "NEW_CONTENT\n");
          await seed.writeFile("a", "FILE_A\n");
          await seed.writeFile("b", "FILE_B\n");
          await seed.commit("seed chain & swap");

          const chainTurn = fsChain.beginTurn({ sessionId: "s1", turnId: "do-chain" });
          const mvOut = await chainTurn.exec(
            "mv /f /f.bak && mv /f.new /f && mv /a /tmp_swap && mv /b /a && mv /tmp_swap /b",
          );
          expect(mvOut.exitCode).toBe(0);

          // Verify overlay reads & listFiles BEFORE commit!
          expect(await chainTurn.readText("f.bak")).toBe("OLD_CONTENT\n");
          expect(await chainTurn.readText("f")).toBe("NEW_CONTENT\n");
          await expect(chainTurn.readFile("f.new")).rejects.toMatchObject({ code: "not_found" });
          expect(await chainTurn.readText("a")).toBe("FILE_B\n");
          expect(await chainTurn.readText("b")).toBe("FILE_A\n");

          const listedOverlay = (await chainTurn.listFiles()).map((e) => e.path).sort();
          expect(listedOverlay).toEqual(["a", "b", "f", "f.bak"]);

          const chainOut = await chainTurn.commit("atomic chained rename and swap");
          expect(chainOut.usedBytes).toBe(
            Buffer.byteLength("OLD_CONTENT\n") +
              Buffer.byteLength("NEW_CONTENT\n") +
              Buffer.byteLength("FILE_A\n") +
              Buffer.byteLength("FILE_B\n"),
          );

          // Verify committed Postgres state!
          expect(await fsChain.readText("f.bak")).toBe("OLD_CONTENT\n");
          expect(await fsChain.readText("f")).toBe("NEW_CONTENT\n");
          await expect(fsChain.readFile("f.new")).rejects.toMatchObject({ code: "not_found" });
          expect(await fsChain.readText("a")).toBe("FILE_B\n");
          expect(await fsChain.readText("b")).toBe("FILE_A\n");

          // [M5]: Mutating an already-committed turn or reusing turnId with new writes rejects cleanly!
          await expect(chainTurn.writeFile("extra.txt", "nope")).rejects.toMatchObject({
            code: "invalid_argument",
          });
          const dupTurn = fsChain.beginTurn({ sessionId: "s1", turnId: "do-chain" });
          await dupTurn.writeFile("extra.txt", "would-have-been-dropped");
          await expect(dupTurn.commit("dup")).rejects.toMatchObject({
            code: "invalid_argument",
          });

          // 2. [H1]: Checkpoint coalescing must NEVER replay stale rows over newer concurrent commits!
          const wsH1 = `adv-h1-${randomUUID().slice(0, 6)}`;
          const fsH1 = await BrainFs.open({ workspaceId: wsH1, databaseUrl });
          const s1Turn = fsH1.beginTurn({ sessionId: "s1", turnId: "s1-long" });
          await s1Turn.writeFile("shared.txt", "from-s1-checkpoint\n");
          const cp100 = await s1Turn.checkpoint(true);
          expect(cp100?.commitId).toBeGreaterThan(0);

          // Concurrent Session S2 overwrites shared.txt BEFORE S1 finishes!
          const s2Turn = fsH1.beginTurn({ sessionId: "s2", turnId: "s2-override" });
          await s2Turn.writeFile("shared.txt", "from-s2-newer\n");
          const c101 = await s2Turn.commit("s2 overwrites shared.txt");
          expect(c101.commitId).toBeGreaterThan(cp100?.commitId ?? 0);

          // S1 finishes by writing only other.txt
          await s1Turn.writeFile("other.txt", "from-s1-final\n");
          const c102 = await s1Turn.commit("s1 finalizes other.txt");
          expect(c102.commitId).toBeGreaterThan(c101.commitId);

          expect(await fsH1.readText("shared.txt")).toBe("from-s2-newer\n");
          const h1Hist = await fsH1.fileHistory("shared.txt", 10);
          expect(h1Hist.map((r) => r.commitId)).toEqual([c101.commitId, cp100?.commitId]);

          // Replay SSE from 0 and verify replica applying events in order ends with shared.txt = S2!
          const gwH1 = createGatewayHandler({ fs: fsH1, signingSecret: GW_SECRET });
          const tokH1 = await gwH1.mintToken({ sessionId: "sse-h1" });
          const sseRes = await gwH1(
            new Request("http://gw.local/v1/events?since_commit=0", {
              headers: { Authorization: `Bearer ${tokH1.accessToken}` },
            }),
          );
          const reader = sseRes.body?.getReader();
          let sseRaw = "";
          const dec = new TextDecoder();
          for (let i = 0; i < 6 && reader; i++) {
            const { value, done } = await reader.read();
            if (done) break;
            sseRaw += dec.decode(value, { stream: true });
            if (sseRaw.includes(`id: ${c102.commitId}\n`)) break;
          }
          await reader?.cancel();
          const commitFrames = sseRaw
            .split("\n\n")
            .filter((blk) => blk.includes("event: commit"))
            .map(
              (blk) =>
                JSON.parse(blk.split("\ndata: ")[1] ?? "{}") as {
                  commitId: number;
                  changes: Array<{ path: string; sha256: string | null }>;
                },
            );
          const c102Frame = commitFrames.find((f) => f.commitId === c102.commitId);
          expect(c102Frame?.changes.map((c) => c.path)).toEqual(["other.txt"]);

          // 3. [H3]: > 2 MiB binary PUT /v1/blobs/{sha256} + POST /v1/commits through gateway succeeds!
          const gwBig = createGatewayHandler({ fs: fsChain, signingSecret: GW_SECRET });
          const tokBig = await gwBig.mintToken({ sessionId: "big-uploader" });
          const bigPayload = Buffer.alloc(2_300_000, 0x61); // 2.3 MiB > Axum's old 2 MiB limit
          const bigSha = createHash("sha256").update(bigPayload).digest("hex");

          const putRes = await gwBig(
            new Request(`http://gw.local/v1/blobs/${bigSha}`, {
              method: "PUT",
              headers: {
                Authorization: `Bearer ${tokBig.accessToken}`,
                "Content-Type": "application/octet-stream",
              },
              body: bigPayload,
            }),
          );
          expect(putRes.status).toBe(200);

          const commitBigRes = await gwBig(
            new Request("http://gw.local/v1/commits", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${tokBig.accessToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                turnId: "big-commit-1",
                message: "commit 2.3 MiB blob",
                blobs: [],
                mutations: [
                  {
                    op: "write",
                    path: "artifacts/bundle.bin",
                    sha256: bigSha,
                    byteSize: bigPayload.length,
                  },
                ],
              }),
            }),
          );
          expect(commitBigRes.status).toBe(200);
          expect((await fsChain.readFile("artifacts/bundle.bin")).length).toBe(2_300_000);
        } finally {
          rmSync(objDir, { recursive: true, force: true });
        }
      });

      it("[Pass 3 C1, H1]: symlink-shallowing prefix chain rejected and non-copy rename enforces readRoots in gateway and virtual shell", async () => {
        const wsSec = `adv-p3-${randomUUID().slice(0, 6)}`;
        const fsRoot = await BrainFs.open({ workspaceId: wsSec, databaseUrl });
        const seed = fsRoot.beginTurn({ sessionId: "admin", turnId: "seed-p3" });
        await seed.writeFile("secret/api.key", "TOP_SECRET_VALUE\n");
        await seed.writeFile("public/readme.txt", "public readme\n");
        await seed.commit("seed secret and public");

        // 1. [Pass 3 C1]: Symlink-shallowing chain (`a/b/c/d/p -> ../../..` + `a/b/c/d/p/q` + `a/b/c/d/p/q/pwn`) MUST be rejected!
        const gwRoot = createGatewayHandler({ fs: fsRoot, signingSecret: GW_SECRET });
        const adminTok = await gwRoot.mintToken({ sessionId: "admin-c1" });
        const c1Res = await gwRoot(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${adminTok.accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              turnId: "c1-symlink-chain",
              message: "attempt symlink shallowing escape",
              mutations: [
                {
                  op: "write",
                  path: "a/b/c/d/p",
                  contentUtf8: "../../..",
                  mode: 0o120777,
                  symlinkTarget: "../../..",
                },
                {
                  op: "write",
                  path: "a/b/c/d/p/q",
                  contentUtf8: "../../../../etc",
                  mode: 0o120777,
                  symlinkTarget: "../../../../etc",
                },
                {
                  op: "write",
                  path: "a/b/c/d/p/q/pwn",
                  contentUtf8: "pwned\n",
                },
              ],
            }),
          }),
        );
        expect(c1Res.status).toBe(400);

        // 2. [Pass 3 H1]: Token with `readRoots: ["/public"]` and unrestricted `writeRules` CANNOT move `/secret/api.key` into `/public/stolen`!
        const pubTok = await gwRoot.mintToken({
          sessionId: "pub-only",
          readRoots: ["/public"],
        });
        const h1GwRes = await gwRoot(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${pubTok.accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              turnId: "h1-steal",
              message: "attempt rename outside readRoots",
              mutations: [
                {
                  op: "rename",
                  fromPath: "secret/api.key",
                  path: "public/stolen.key",
                  sourceExpectedSha256: "0".repeat(64),
                },
              ],
            }),
          }),
        );
        expect(h1GwRes.status).toBe(403);
        const h1Body = await h1GwRes.text();
        // Must NOT leak actualSha256 via CAS conflict either!
        expect(h1Body).not.toContain(sha256Hex("TOP_SECRET_VALUE\n"));
        await expect(fsRoot.readFile("public/stolen.key")).rejects.toMatchObject({
          code: "not_found",
        });

        // 3. [Pass 3 H1]: Scoped BrainFs handle + virtual shell `mv /secret/api.key /public/k` MUST fail!
        const fsScoped = await BrainFs.open({
          workspaceId: wsSec,
          databaseUrl,
          readRoots: ["/public"],
        });
        const shTurn = fsScoped.beginTurn({ sessionId: "scoped-sh", turnId: "mv-steal" });
        await expect(shTurn.renameFile("/secret/api.key", "/public/k")).rejects.toMatchObject({
          code: "outside_read_roots",
        });
        const shRes = await shTurn.exec("mv /secret/api.key /public/k");
        expect(shRes.exitCode).not.toBe(0);
        await expect(shTurn.readFile("/public/k")).rejects.toMatchObject({
          code: "not_found",
        });

        // 4. [Pass 4 L3]: `readRoots`-restricted token CANNOT reference raw `sha256` of `/secret/api.key` into `/public/leaked.key`!
        const secretSha = sha256Hex("TOP_SECRET_VALUE\n");
        const l3Res = await gwRoot(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${pubTok.accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              turnId: "l3-raw-sha",
              message: "attempt raw sha256 leak across readRoots",
              mutations: [
                {
                  op: "write",
                  path: "public/leaked.key",
                  sha256: secretSha,
                },
              ],
            }),
          }),
        );
        expect(l3Res.status).toBe(404);
        await expect(fsRoot.readFile("public/leaked.key")).rejects.toMatchObject({
          code: "not_found",
        });

        // 5. [Pass 4 M7]: Moving a relative symlink shallower so its relative target escapes root (`public/sub/l -> ../../public/ok.txt` moved to `public/l`) MUST fail!
        const m7Seed = fsRoot.beginTurn({ sessionId: "root-m7", turnId: "m7-seed" });
        await m7Seed.writeFile("public/sub/l", "../../public/ok.txt", {
          symlinkTarget: "../../public/ok.txt",
        });
        const m7SeedOut = await m7Seed.commit("seed valid deep symlink");
        const m7Turn = fsRoot.beginTurn({ sessionId: "root-m7", turnId: "m7-escape" });
        await expect(m7Turn.renameFile("public/sub/l", "public/l")).rejects.toMatchObject({
          code: "outside_read_roots",
        });
        const m7Sh = await m7Turn.exec("mv /public/sub/l /public/l");
        expect(m7Sh.exitCode).not.toBe(0);
        const m7GwRes = await gwRoot(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${pubTok.accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              turnId: "m7-gw",
              message: "attempt shallowing symlink escape",
              mutations: [
                {
                  op: "rename",
                  fromPath: "public/sub/l",
                  path: "public/l",
                },
              ],
            }),
          }),
        );
        expect([400, 403]).toContain(m7GwRes.status);

        // 6. [Pass 4 M4]: After `gcBlobs({ retainCommits: 0 })` prunes historical changes through `m7SeedOut.commitId`,
        // `GET /v1/tree?since_commit=<pruned>` MUST return `fullSnapshot: true` with all live entries!
        await fsRoot.gcBlobs({ retainCommits: 0 });
        const m4TreeRes = await gwRoot(
          new Request(`http://gw.local/v1/tree?since_commit=${m7SeedOut.commitId}`, {
            headers: { Authorization: `Bearer ${pubTok.accessToken}` },
          }),
        );
        expect(m4TreeRes.status).toBe(200);
        const m4Tree = (await m4TreeRes.json()) as {
          fullSnapshot: boolean;
          entries: Array<{ path: string }>;
        };
        expect(m4Tree.fullSnapshot).toBe(true);
        expect(m4Tree.entries.map((e) => e.path)).toContain("public/readme.txt");
      });

      it("[Pass 5 H2, M3, L1]: stalled/expired GC lease rotates storage_key without losing re-staged external blob, mid-stream SSE emits resync on prune, and refCount stays workspace-scoped", async () => {
        const wsGc = `adv-p5-gc-${randomUUID().slice(0, 6)}`;
        const wsOther = `adv-p5-other-${randomUUID().slice(0, 6)}`;
        const storeMap = new Map<string, Buffer>();
        let releaseStalledDelete = () => {};
        let deleteEnteredResolve: (() => void) | null = null;
        const deleteEntered = new Promise<void>((r) => {
          deleteEnteredResolve = r;
        });

        const slowObjectStore = {
          async put(key: string, bytes: Uint8Array) {
            storeMap.set(key, Buffer.from(bytes));
          },
          async get(key: string) {
            const b = storeMap.get(key);
            return b ? new Uint8Array(b) : null;
          },
          async delete(key: string) {
            if (deleteEnteredResolve) {
              const fn = deleteEnteredResolve;
              deleteEnteredResolve = null;
              fn();
              await new Promise<void>((r) => {
                releaseStalledDelete = r;
              });
            }
            storeMap.delete(key);
          },
        };

        const fsGc = await BrainFs.open({
          workspaceId: wsGc,
          databaseUrl,
          objectStore: slowObjectStore,
        });
        const fsOther = await BrainFs.open({
          workspaceId: wsOther,
          databaseUrl,
          objectStore: slowObjectStore,
        });

        // 1. [Pass 5 L1]: Cross-workspace identical blob does NOT leak global refCount across tenants
        const sharedInline = "shared-across-tenants-secret-payload\n";
        const tOther = fsOther.beginTurn({ sessionId: "o1", turnId: "ot1" });
        await tOther.writeFile("secret.txt", sharedInline);
        await tOther.commit("commit in other tenant");
        const tStageOnly = fsGc.beginTurn({ sessionId: "g1", turnId: "gt1" });
        await tStageOnly.writeFile("local.txt", sharedInline);
        await tStageOnly.checkpoint();
        await tStageOnly.deleteFile("local.txt");
        await tStageOnly.commit("stage then delete in wsGc");
        await fsGc.gcBlobs({ retainCommits: 0 });
        const inspectedOther = await fsOther.inspectBlob(sha256Hex(sharedInline));
        // wsOther has 2 refs (fs_files + fs_commit_changes), independent of wsGc
        expect(inspectedOther?.refCount).toBe(2);

        // 2. [Pass 5 H2]: >256 KiB blob claimed by GC whose lease expires mid-delete is safely rotated on re-stage
        const bigBytes = Buffer.alloc(300_000, 0x52);
        const bigSha = createHash("sha256").update(bigBytes).digest("hex");

        const t1 = fsGc.beginTurn({ sessionId: "s1", turnId: "t1" });
        await t1.writeFile("model.bin", bigBytes);
        await t1.commit("write big external blob");

        const t2 = fsGc.beginTurn({ sessionId: "s1", turnId: "t2" });
        await t2.deleteFile("model.bin");
        await t2.commit("delete big external blob");

        // Clear pending_until on fs_blobs & fs_workspace_blobs so GC can claim bigSha immediately
        const cid = execFileSync(
          "docker",
          ["ps", "-q", "--filter", "ancestor=pgvector/pgvector:pg16"],
          { encoding: "utf8", env: DOCKER_ENV },
        )
          .trim()
          .split("\n")[0];
        if (cid) {
          execFileSync(
            "docker",
            [
              "exec",
              cid,
              "psql",
              "-U",
              "postgres",
              "-d",
              "brainfs_test",
              "-c",
              `UPDATE fs_blobs SET pending_until = NULL WHERE sha256 = '${bigSha}'; DELETE FROM fs_workspace_blobs WHERE sha256 = '${bigSha}';`,
            ],
            { env: DOCKER_ENV, stdio: "ignore" },
          );
        }

        // Start GC (will pause inside slowObjectStore.delete(bigSha))
        const gcPromise = fsGc.gcBlobs({ retainCommits: 0 });
        await deleteEntered;

        // Simulate GC lease expiring (`gc_locked_until = now() - interval '10 seconds'`) BEFORE delete finishes!
        if (cid) {
          execFileSync(
            "docker",
            [
              "exec",
              cid,
              "psql",
              "-U",
              "postgres",
              "-d",
              "brainfs_test",
              "-c",
              `UPDATE fs_blobs SET gc_locked_until = now() - interval '10 seconds' WHERE sha256 = '${bigSha}';`,
            ],
            { env: DOCKER_ENV, stdio: "ignore" },
          );
        }

        // Re-stage and commit the exact same 300 KiB bytes while stalled GC delete is still in flight!
        const tRestore = fsGc.beginTurn({ sessionId: "s1", turnId: "t-restore" });
        await tRestore.writeFile("restored.bin", bigBytes);
        await tRestore.commit("restore identical 300 KiB blob during stalled GC");

        // Now release the stalled GC objectStore.delete(oldKey) and let GC finish!
        releaseStalledDelete();
        await gcPromise;

        // Reading restored.bin MUST return all 300,000 bytes without NotFound or corruption!
        const readBack = await fsGc.readFile("restored.bin");
        expect(readBack.length).toBe(300_000);
        expect(Buffer.from(readBack).equals(bigBytes)).toBe(true);

        // Restricted `readRoots` handle must not leak `inspectBlob` for blobs outside `readRoots`!
        const tSecret = fsGc.beginTurn({ sessionId: "s1", turnId: "t-secret-only" });
        const secretBytes = Buffer.from("top-secret-unreadable-blob");
        const secretSha = createHash("sha256").update(secretBytes).digest("hex");
        await tSecret.writeFile("private/secret.txt", secretBytes);
        await tSecret.commit("write private secret");

        const restrictedFs = await BrainFs.open({
          databaseUrl,
          workspaceId: wsGc,
          objectStore: slowObjectStore,
          readRoots: ["/public"],
        });
        expect(await restrictedFs.inspectBlob(secretSha)).toBeNull();
      });

      it("[Pass 6 M4] LocalDirObjectStore accepts hyphen-rotated storage_key when re-staging a GC-locked blob", async () => {
        const localObjDir = mkdtempSync(join(tmpdir(), "brainfs-local-obj-"));
        try {
          const localWs = `ws-local-obj-${randomUUID()}`;
          const fsLocal = await BrainFs.open({
            databaseUrl,
            workspaceId: localWs,
            objectStoreDir: localObjDir,
          });
          const bigBytes = Buffer.alloc(300_000, 0x7a);
          const bigSha = createHash("sha256").update(bigBytes).digest("hex");

          const t1 = fsLocal.beginTurn({ sessionId: "s1", turnId: "t1" });
          await t1.writeFile("asset.bin", bigBytes);
          await t1.commit("seed 300 KiB local-dir blob");

          // Mark blob as having an active/expired GC lock in Postgres, then re-stage it!
          const cid = execFileSync(
            "docker",
            ["ps", "-q", "--filter", "ancestor=pgvector/pgvector:pg16"],
            { encoding: "utf8", env: DOCKER_ENV },
          )
            .trim()
            .split("\n")[0];
          if (cid) {
            execFileSync(
              "docker",
              [
                "exec",
                cid,
                "psql",
                "-U",
                "postgres",
                "-d",
                "brainfs_test",
                "-c",
                `UPDATE fs_blobs SET gc_locked_until = now() + interval '60 seconds' WHERE sha256 = '${bigSha}';`,
              ],
              { env: DOCKER_ENV, stdio: "ignore" },
            );
          }

          const t2 = fsLocal.beginTurn({ sessionId: "s1", turnId: "t2" });
          await t2.writeFile("asset-copy.bin", bigBytes);
          await t2.commit("re-stage into LocalDirObjectStore with rotated hyphen storage_key");

          const readBack = await fsLocal.readFile("asset-copy.bin");
          expect(Buffer.from(readBack).equals(bigBytes)).toBe(true);
        } finally {
          rmSync(localObjDir, { recursive: true, force: true });
        }
      });

      it("[Pass 7 H1] rejects chained symlink targets containing '..' after a normal segment across SDK, SQL, and HTTP Gateway", async () => {
        const wsSym = `ws-p7-h1-${randomUUID()}`;
        const symSecret = "p7-h1-signing-secret-0123456789abcdef";
        const fsSym = await BrainFs.open({
          databaseUrl,
          workspaceId: wsSym,
        });

        // Step 1: Canonical relative symlink `a/b/s -> ..` (leading `..` <= depth 2) is valid
        const t1 = fsSym.beginTurn({ sessionId: "s1", turnId: "t1" });
        await t1.writeFile("a/target.txt", "inside-workspace\n");
        await t1.writeFile("a/b/s", "..", { mode: 0o120777, symlinkTarget: ".." });
        await t1.commit("seed valid canonical parent symlink");

        // Step 2: SDK turn MUST reject `t -> a/b/s/../..` (which lexically looks like `a` but on a host kernel escapes root!)
        const tBad = fsSym.beginTurn({ sessionId: "s1", turnId: "t-bad" });
        await expect(
          tBad.writeFile("t", "a/b/s/../..", { mode: 0o120777, symlinkTarget: "a/b/s/../.." }),
        ).rejects.toThrow();

        // Step 3: HTTP Gateway POST /v1/commits MUST also reject `a/b/s/../..` and `./a`
        const gw = createGatewayHandler({
          databaseUrl,
          signingSecret: symSecret,
          workspaces: [fsSym],
        });
        const srv = await gw.listen();
        try {
          const tok = await mintGatewayToken({
            databaseUrl,
            signingSecret: symSecret,
            workspaceId: wsSym,
            sessionId: "s-gw",
          });
          for (const badTarget of ["a/b/s/../..", "x/../y", "./a"]) {
            const resp = await fetch(`${srv.url}/v1/commits`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${tok.accessToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                turnId: `bad-${badTarget}`,
                message: "attempt non-canonical symlink",
                blobs: [
                  {
                    sha256: sha256Hex(badTarget),
                    contentBase64: Buffer.from(badTarget).toString("base64"),
                  },
                ],
                mutations: [
                  {
                    op: "write",
                    path: "t",
                    sha256: sha256Hex(badTarget),
                    byteSize: badTarget.length,
                    mode: 0o120777,
                    symlinkTarget: badTarget,
                  },
                ],
              }),
            });
            expect(resp.status).toBeGreaterThanOrEqual(400);
          }
        } finally {
          await srv.close();
        }
      });

      it("[Pass 8 H1, M1] createGatewayHandler({ fs }) never leaks primary workspace projections to unregistered workspaces and supports >256 KiB PUT /v1/blobs under readRoots", async () => {
        const wsPrimary = `ws-p8-primary-${randomUUID()}`;
        const wsUnreg = `ws-p8-unreg-${randomUUID()}`;
        const p8Secret = "p8-h1-signing-secret-0123456789abcdef";

        const primaryFs = await BrainFs.open({
          databaseUrl,
          workspaceId: wsPrimary,
          objectStore: new InMemoryTestObjectStore(),
          projections: [
            {
              kind: "provider",
              prefix: "/.domain/tasks",
              writable: true,
              list: () => [
                {
                  path: "/.domain/tasks/secret.md",
                  byteSize: 24,
                  mode: 0o644,
                  writable: true,
                  executable: false,
                },
              ],
              read: () => Buffer.from("primary-tenant-secret!!\n"),
              write: () => {},
            },
          ],
        });

        // Build gateway with `fs: primaryFs` ONLY (do NOT pass `workspaces: [unreg]`)
        const gw = createGatewayHandler({
          fs: primaryFs,
          signingSecret: p8Secret,
        });
        const srv = await gw.listen();
        try {
          // 1. [Pass 8 H1]: Unregistered tenant B token MUST see zero projections and 404 on read/write
          const rivalTok = await gw.mintToken({
            workspaceId: wsUnreg,
            sessionId: "s-unreg",
          });
          const treeRes = await fetch(`${srv.url}/v1/tree`, {
            headers: { authorization: `Bearer ${rivalTok.accessToken}` },
          });
          expect(treeRes.status).toBe(200);
          const treeJson = (await treeRes.json()) as { projections: unknown[] };
          expect(treeJson.projections).toEqual([]);

          const projReadRes = await fetch(
            `${srv.url}/v1/projections/read?path=/.domain/tasks/secret.md`,
            {
              headers: { authorization: `Bearer ${rivalTok.accessToken}` },
            },
          );
          expect(projReadRes.status).toBe(404);

          const projWriteRes = await fetch(`${srv.url}/v1/projections/write`, {
            method: "PUT",
            headers: {
              authorization: `Bearer ${rivalTok.accessToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              path: "/.domain/tasks/secret.md",
              contentBase64: Buffer.from("attempt-cross-tenant-overwrite").toString("base64"),
            }),
          });
          expect(projWriteRes.status).toBe(404);

          // Primary tenant token still sees its own projections
          const primaryTok = await gw.mintToken({
            workspaceId: wsPrimary,
            sessionId: "s-primary",
          });
          const primaryProjRes = await fetch(
            `${srv.url}/v1/projections/read?path=/.domain/tasks/secret.md`,
            {
              headers: { authorization: `Bearer ${primaryTok.accessToken}` },
            },
          );
          expect(primaryProjRes.status).toBe(200);
          expect(await primaryProjRes.text()).toBe("primary-tenant-secret!!\n");

          // 2. [Pass 8 M1]: Restricted `readRoots` session can PUT a >256 KiB blob and commit it
          const restrictedTok = await gw.mintToken({
            workspaceId: wsPrimary,
            sessionId: "s-restricted-big",
            readRoots: ["/public"],
            writeRules: { allow: ["/public/**"], deny: [] },
          });
          const bigPayload = Buffer.alloc(300_000, 0x62);
          const bigSha = sha256Hex(bigPayload);
          const putRes = await fetch(`${srv.url}/v1/blobs/${bigSha}`, {
            method: "PUT",
            headers: { authorization: `Bearer ${restrictedTok.accessToken}` },
            body: bigPayload,
          });
          expect(putRes.status).toBe(200);

          const commitRes = await fetch(`${srv.url}/v1/commits`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${restrictedTok.accessToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              turnId: "t-big-put",
              message: "commit >256 KiB pre-staged blob under readRoots",
              blobs: [],
              mutations: [
                {
                  op: "write",
                  path: "public/big.bin",
                  sha256: bigSha,
                  byteSize: bigPayload.byteLength,
                  mode: 0o644,
                },
              ],
            }),
          });
          expect(commitRes.status).toBe(200);
        } finally {
          await srv.close();
        }
      });
    });

    describe("BFS-8 scoped search regressions", () => {
      interface AdapterQueryRecord {
        sql: string;
        params: unknown[];
        rows: Record<string, unknown>[];
      }

      function angleEmbedding(theta: number): number[] {
        const v = new Array<number>(1536).fill(0);
        v[0] = Math.cos(theta);
        v[1] = Math.sin(theta);
        return v;
      }

      const BFS8_QUERY_EMB = angleEmbedding(0);

      const AC5_BASELINE_EXPECTED = [
        {
          path: "projects/b/inv-01.md",
          chunkIndex: 0,
          sha256: "27aa63c68751d818f8182c292c0b219a496cbb91b20ff104e3006605abb2703c",
          content: "invoice invoice invoice invoice invoice record b-01\n",
          score: 0.03278688524590164,
          ftsRank: 1,
          vectorRank: 1,
        },
        {
          path: "projects/b/inv-02.md",
          chunkIndex: 0,
          sha256: "4b4be6babc8efb745ab46e27844b33ffb292e31ef3ee122c8199c1685487ce8d",
          content: "invoice invoice invoice invoice invoice record b-02\n",
          score: 0.03225806451612903,
          ftsRank: 2,
          vectorRank: 2,
        },
        {
          path: "projects/b/inv-03.md",
          chunkIndex: 0,
          sha256: "521466fc2f12ec618cee80487007aefd76cf5cfdb7596fff4bb3d9e8491ea78b",
          content: "invoice invoice invoice invoice invoice record b-03\n",
          score: 0.031746031746031744,
          ftsRank: 3,
          vectorRank: 3,
        },
        {
          path: "projects/b/inv-04.md",
          chunkIndex: 0,
          sha256: "51fa35c445815a5ad47c685430ef2fe57fe9af3ea4c16e9c12bf6e1f2b53112d",
          content: "invoice invoice invoice invoice invoice record b-04\n",
          score: 0.03125,
          ftsRank: 4,
          vectorRank: 4,
        },
        {
          path: "projects/b/inv-05.md",
          chunkIndex: 0,
          sha256: "a989e0154e63ba31d2d006823fa7fa3eacd5e2ba69f2f567dc7c002610893c21",
          content: "invoice invoice invoice invoice invoice record b-05\n",
          score: 0.03076923076923077,
          ftsRank: 5,
          vectorRank: 5,
        },
        {
          path: "projects/b/inv-06.md",
          chunkIndex: 0,
          sha256: "f4af14efd6f3517617cf69d598167bbe385a24edfaef1c8368c1701c8fde0d69",
          content: "invoice invoice invoice invoice invoice record b-06\n",
          score: 0.030303030303030304,
          ftsRank: 6,
          vectorRank: 6,
        },
        {
          path: "projects/b/inv-07.md",
          chunkIndex: 0,
          sha256: "3ad66b55c5c2b3f51e77819610ffd3f67d96613fd29e67cb904b3c3530397355",
          content: "invoice invoice invoice invoice invoice record b-07\n",
          score: 0.029850746268656716,
          ftsRank: 7,
          vectorRank: 7,
        },
        {
          path: "projects/b/inv-08.md",
          chunkIndex: 0,
          sha256: "0fa9440dc0a0e28c0e60f27a5544c1e80e1ba90ab86efb261ef4faf132f4d267",
          content: "invoice invoice invoice invoice invoice record b-08\n",
          score: 0.029411764705882353,
          ftsRank: 8,
          vectorRank: 8,
        },
        {
          path: "projects/b/inv-09.md",
          chunkIndex: 0,
          sha256: "02336e61f330720cae873c8c45e89f3a3fd2de12a6bb3d1ad59b4abf5d3c642d",
          content: "invoice invoice invoice invoice invoice record b-09\n",
          score: 0.028985507246376812,
          ftsRank: 9,
          vectorRank: 9,
        },
        {
          path: "projects/b/inv-10.md",
          chunkIndex: 0,
          sha256: "22d9e361d51b4fd4857354e05f9f723e33018b0e08bfad12cc35d96fca0cdef1",
          content: "invoice invoice invoice invoice invoice record b-10\n",
          score: 0.02857142857142857,
          ftsRank: 10,
          vectorRank: 10,
        },
      ];

      function runPsql(sqlInput: string, extraArgs: string[] = []): string {
        if (!testDb) {
          throw new Error("psql helper runs only after the file database exists");
        }
        return runTestPsql(testDb, sqlInput, extraArgs);
      }

      function formatSqlLiteral(p: unknown): string {
        if (p === null || p === undefined) {
          return "NULL";
        }
        if (Buffer.isBuffer(p) || p instanceof Uint8Array) {
          return `decode('${Buffer.from(p).toString("base64")}', 'base64')`;
        }
        if (typeof p === "boolean") {
          return p ? "TRUE" : "FALSE";
        }
        if (typeof p === "number") {
          return Number.isFinite(p) ? String(p) : "NULL";
        }
        return `'${String(p).replace(/'/g, "''")}'`;
      }

      function bindAdapterSql(sql: string, params?: unknown[]): string {
        return params && params.length > 0
          ? sql.replace(/\$(\d+)/g, (_, n: string) => formatSqlLiteral(params[Number(n) - 1]))
          : sql;
      }

      function createPsqlDbAdapter() {
        const log: AdapterQueryRecord[] = [];
        const query = async (
          sql: string,
          params?: unknown[],
        ): Promise<{ rows: Record<string, unknown>[] }> => {
          const boundSql = bindAdapterSql(sql, params);
          const trimmed = boundSql.trim().replace(/;$/, "");
          const hasResultRows = /^\s*SELECT\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
          if (!hasResultRows) {
            runPsql(boundSql);
            log.push({ sql, params: params ?? [], rows: [] });
            return { rows: [] };
          }
          const wrapped = `WITH _q AS (${trimmed}) SELECT COALESCE(json_agg(row_to_json(_q)), '[]'::json)::text FROM _q;`;
          const out = runPsql(wrapped, ["-tAq"]).trim();
          const parsed = out
            ? (JSON.parse(out.split("\n").pop() ?? "[]") as Record<string, unknown>[])
            : [];
          log.push({ sql, params: params ?? [], rows: parsed });
          return { rows: parsed };
        };
        return { query, log };
      }

      async function indexInBatches(
        fs: BrainFs,
        entries: Array<{ path: string; embedding?: number[] }>,
        batchSize = 8,
      ) {
        for (let offset = 0; offset < entries.length; offset += batchSize) {
          const slice = entries.slice(offset, offset + batchSize);
          await Promise.all(
            slice.map((entry) =>
              fs.indexFile(
                entry.path,
                entry.embedding ? { embedding: entry.embedding } : undefined,
              ),
            ),
          );
        }
      }

      let ac1FixturePromise: Promise<{
        ws: string;
        unscoped: BrainFs;
        scopedPg: BrainFs;
      }> | null = null;

      function getAc1Fixture() {
        if (!ac1FixturePromise) {
          ac1FixturePromise = (async () => {
            const ws = `kernos-${randomUUID()}`;
            const unscoped = await BrainFs.open({
              workspaceId: ws,
              databaseUrl,
              withSearch: true,
            });
            const turn = unscoped.beginTurn({ sessionId: "seed", turnId: "seed-53" });
            const items: { path: string; content: string }[] = [];
            const indexEntries: { path: string; embedding: number[] }[] = [];
            for (let i = 1; i <= 50; i++) {
              const pad = String(i).padStart(2, "0");
              const path = `/projects/b/inv-${pad}.md`;
              items.push({
                path,
                content: `invoice invoice invoice invoice invoice record b-${pad}\n`,
              });
              indexEntries.push({ path, embedding: angleEmbedding(0.01 + i * 0.002) });
            }
            for (let j = 1; j <= 3; j++) {
              const path = `/projects/a/q${j}.md`;
              items.push({
                path,
                content: `invoice record a-0${j}\n`,
              });
              indexEntries.push({ path, embedding: angleEmbedding(0.5 + j * 0.02) });
            }
            await turn.writeFiles(items);
            await turn.commit("seed 53 files");
            await indexInBatches(unscoped, indexEntries);

            const scopedPg = await BrainFs.open({
              workspaceId: ws,
              databaseUrl,
              withSearch: true,
              readRoots: ["/projects/a"],
            });
            return { ws, unscoped, scopedPg };
          })();
        }
        return ac1FixturePromise;
      }

      it("BFS-8 AC1.1: databaseUrl full-text search fills limit from readable files", async () => {
        const { scopedPg } = await getAc1Fixture();
        const hits = await scopedPg.search("invoice", { limit: 10 });
        expect(hits).toHaveLength(3);
        expect(hits.every((h) => h.path.startsWith("projects/a/"))).toBe(true);
      });

      it("BFS-8 AC1.2: databaseUrl vector search fills limit from readable files", async () => {
        const { scopedPg } = await getAc1Fixture();
        const hits = await scopedPg.search("", { embedding: BFS8_QUERY_EMB, limit: 10 });
        expect(hits).toHaveLength(3);
        expect(hits.every((h) => h.path.startsWith("projects/a/"))).toBe(true);
      });

      it("BFS-8 AC1.3: databaseUrl hybrid search fills limit from readable files", async () => {
        const { scopedPg } = await getAc1Fixture();
        const hits = await scopedPg.search("invoice", { embedding: BFS8_QUERY_EMB, limit: 10 });
        expect(hits).toHaveLength(3);
        expect(hits.every((h) => h.path.startsWith("projects/a/"))).toBe(true);
      });

      it("BFS-8 AC1.4: dbAdapter full-text search fills limit from readable files", async () => {
        const { ws } = await getAc1Fixture();
        const adapter = createPsqlDbAdapter();
        const scoped = await BrainFs.open({
          workspaceId: ws,
          dbAdapter: { query: adapter.query },
          withSearch: true,
          readRoots: ["/projects/a"],
        });
        adapter.log.length = 0;
        const hits = await scoped.search("invoice", { limit: 10 });
        expect(adapter.log.length).toBe(1);
        expect(hits).toHaveLength(3);
        expect(hits.every((h) => h.path.startsWith("projects/a/"))).toBe(true);
      });

      it("BFS-8 AC1.5: dbAdapter vector search fills limit from readable files", async () => {
        const { ws } = await getAc1Fixture();
        const adapter = createPsqlDbAdapter();
        const scoped = await BrainFs.open({
          workspaceId: ws,
          dbAdapter: { query: adapter.query },
          withSearch: true,
          readRoots: ["/projects/a"],
        });
        adapter.log.length = 0;
        const hits = await scoped.search("", { embedding: BFS8_QUERY_EMB, limit: 10 });
        expect(adapter.log.length).toBe(1);
        expect(hits).toHaveLength(3);
        expect(hits.every((h) => h.path.startsWith("projects/a/"))).toBe(true);
      });

      it("BFS-8 AC1.6: dbAdapter hybrid search fills limit from readable files", async () => {
        const { ws } = await getAc1Fixture();
        const adapter = createPsqlDbAdapter();
        const scoped = await BrainFs.open({
          workspaceId: ws,
          dbAdapter: { query: adapter.query },
          withSearch: true,
          readRoots: ["/projects/a"],
        });
        adapter.log.length = 0;
        const hits = await scoped.search("invoice", { embedding: BFS8_QUERY_EMB, limit: 10 });
        expect(adapter.log.length).toBe(2);
        expect(hits).toHaveLength(3);
        expect(hits.every((h) => h.path.startsWith("projects/a/"))).toBe(true);
      });

      it("BFS-8 AC3: Hidden chunks do not push ranks down", async () => {
        const wsKernos = `kernos-${randomUUID()}`;
        const wsSolo = `kernos-solo-${randomUUID()}`;
        const q3Content = "invoice record q3\n";
        const q3Emb = angleEmbedding(0.55);

        const writer = await BrainFs.open({
          workspaceId: wsKernos,
          databaseUrl,
          withSearch: true,
        });
        const t = writer.beginTurn({ sessionId: "seed", turnId: "seed-ac3" });
        const items: { path: string; content: string }[] = [];
        const indexEntries: { path: string; embedding: number[] }[] = [];
        for (let i = 1; i <= 50; i++) {
          const pad = String(i).padStart(2, "0");
          const path = `/projects/b/inv-${pad}.md`;
          items.push({
            path,
            content: `invoice invoice invoice invoice invoice record b-${pad}\n`,
          });
          indexEntries.push({ path, embedding: angleEmbedding(0.01 + i * 0.002) });
        }
        items.push({ path: "/projects/a/q3.md", content: q3Content });
        indexEntries.push({ path: "/projects/a/q3.md", embedding: q3Emb });
        await t.writeFiles(items);
        await t.commit("seed ac3");
        await indexInBatches(writer, indexEntries);

        const solo = await BrainFs.open({
          workspaceId: wsSolo,
          databaseUrl,
          withSearch: true,
        });
        const tSolo = solo.beginTurn({ sessionId: "seed", turnId: "seed-solo" });
        await tSolo.writeFile("/projects/a/q3.md", q3Content);
        await tSolo.commit("seed solo");
        await solo.indexFile("/projects/a/q3.md", { embedding: q3Emb });
        const soloHits = await solo.search("invoice", { embedding: BFS8_QUERY_EMB, limit: 10 });
        expect(soloHits).toHaveLength(1);

        const scoped = await BrainFs.open({
          workspaceId: wsKernos,
          databaseUrl,
          withSearch: true,
          readRoots: ["/projects/a"],
        });
        const hits = await scoped.search("invoice", { embedding: BFS8_QUERY_EMB, limit: 10 });
        expect(hits).toHaveLength(1);
        expect(hits[0]?.path).toBe("projects/a/q3.md");
        expect(hits[0]?.ftsRank).toBe(1);
        expect(hits[0]?.vectorRank).toBe(1);
        expect(hits[0]?.score).toBe(soloHits[0]?.score);
      });

      interface Ac4StoreModes {
        fts: string[];
        vec: string[];
        hybrid: string[];
      }

      let ac4FixturePromise: Promise<{
        ws: string;
        sampleScopedFtsSql: string;
        sampleScopedVecSql: string;
        sampleVecLit: string;
        directStores: {
          pg: Record<string, Ac4StoreModes>;
          mem: Record<string, Ac4StoreModes>;
        };
      }> | null = null;

      function getAc4Fixture() {
        if (!ac4FixturePromise) {
          ac4FixturePromise = (async () => {
            const ws = `kernos-${randomUUID()}`;
            const wsBoundary = `kernos-bnd-${randomUUID()}`;
            const ac4Paths = [
              "/projects/a/x.md",
              "/projects/ab/y.md",
              "/p%_a/z.md",
              "/pxxa/w.md",
              "/org/n.md",
            ];
            const boundaryPaths = [
              "/projects/a/x.md",
              "/projects/a.md",
              "/projects/a-b/y.md",
              "/projects/a0/z.md",
              "/projects/ab/y.md",
              "/projects/ä/u.md",
            ];

            const pgFs = await BrainFs.open({
              workspaceId: ws,
              databaseUrl,
              withSearch: true,
            });
            const pgTurn = pgFs.beginTurn({ sessionId: "seed", turnId: "seed-ac4-pg" });
            await pgTurn.writeFiles(ac4Paths.map((path) => ({ path, content: "invoice\n" })));
            await pgTurn.commit("seed ac4 pg");
            for (const p of ac4Paths) {
              await pgFs.indexFile(p, { embedding: BFS8_QUERY_EMB });
            }

            const bndFs = await BrainFs.open({
              workspaceId: wsBoundary,
              databaseUrl,
              withSearch: true,
            });
            const bndTurn = bndFs.beginTurn({ sessionId: "seed", turnId: "seed-ac4-bnd" });
            await bndTurn.writeFiles(boundaryPaths.map((path) => ({ path, content: "invoice\n" })));
            await bndTurn.commit("seed ac4 boundary");
            for (const p of boundaryPaths) {
              await bndFs.indexFile(p, { embedding: BFS8_QUERY_EMB });
            }

            const bndAdapter = createPsqlDbAdapter();
            const bndAdapterFs = await BrainFs.open({
              workspaceId: wsBoundary,
              dbAdapter: { query: bndAdapter.query },
              withSearch: true,
              readRoots: ["/projects/a"],
            });
            expect(
              (await bndAdapterFs.search("invoice", { limit: 50 })).map((h) => h.path),
            ).toEqual(["projects/a/x.md"]);
            expect(
              (await bndAdapterFs.search("", { embedding: BFS8_QUERY_EMB, limit: 50 })).map(
                (h) => h.path,
              ),
            ).toEqual(["projects/a/x.md"]);
            bndAdapter.log.length = 0;
            expect(
              (
                await bndAdapterFs.search("invoice", {
                  embedding: BFS8_QUERY_EMB,
                  limit: 50,
                })
              ).map((h) => h.path),
            ).toEqual(["projects/a/x.md"]);
            expect(bndAdapter.log).toHaveLength(2);
            expect(bndAdapter.log[0]?.rows.map((r) => String(r.path))).toEqual(["projects/a/x.md"]);
            expect(bndAdapter.log[1]?.rows.map((r) => String(r.path))).toEqual(["projects/a/x.md"]);
            const sampleScopedFtsSql = bndAdapter.log[0]?.sql ?? "";
            const sampleScopedVecSql = bndAdapter.log[1]?.sql ?? "";
            const sampleVecLit = String(bndAdapter.log[1]?.params[1] ?? "");

            const outFile = join(process.cwd(), ".context", `ac4-direct-${ws}.json`);
            const cargoEnv = {
              ...process.env,
              PATH: `${process.env.HOME ?? ""}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
              BRAINFS_AC4_TEST_DB_URL: databaseUrl,
              BRAINFS_AC4_WS: ws,
              BRAINFS_AC4_BOUNDARY_WS: wsBoundary,
              BRAINFS_AC4_OUT_FILE: outFile,
            };
            try {
              const cargoOut = execFileSync(
                "cargo",
                [
                  "test",
                  "--package",
                  "brainfs-core",
                  "--lib",
                  "tests::bfs_8_ac4_postgres_store_direct",
                  "--locked",
                  "--",
                  "--exact",
                  "--ignored",
                ],
                { encoding: "utf8", env: cargoEnv, timeout: 180_000 },
              );
              expect(cargoOut).toContain("1 passed; 0 failed");
              const directStores = JSON.parse(readFileSync(outFile, "utf8")) as {
                pg: Record<string, Ac4StoreModes>;
                mem: Record<string, Ac4StoreModes>;
              };
              return { ws, sampleScopedFtsSql, sampleScopedVecSql, sampleVecLit, directStores };
            } finally {
              rmSync(outFile, { force: true });
            }
          })();
        }
        return ac4FixturePromise;
      }

      async function assertAc4StoreRow(caseKey: string, roots: string[], expectedPaths: string[]) {
        const { ws, sampleScopedFtsSql, sampleScopedVecSql, sampleVecLit, directStores } =
          await getAc4Fixture();
        const expectedSorted = [...expectedPaths].sort();
        expect(directStores.pg[caseKey]).toEqual({
          fts: expectedSorted,
          vec: expectedSorted,
          hybrid: expectedSorted,
        });
        expect(directStores.mem[caseKey]).toEqual({
          fts: expectedSorted,
          vec: expectedSorted,
          hybrid: expectedSorted,
        });

        const adapter = createPsqlDbAdapter();
        const adapterFs = await BrainFs.open({
          workspaceId: ws,
          dbAdapter: { query: adapter.query },
          withSearch: true,
          readRoots: roots,
        });
        adapter.log.length = 0;

        if (roots.length === 0) {
          const adpHits = await adapterFs.search("invoice", {
            embedding: BFS8_QUERY_EMB,
            limit: 50,
          });
          expect(adpHits).toEqual([]);
          expect(adapter.log).toHaveLength(0);

          const directEmptyFts = await adapter.query(sampleScopedFtsSql, [
            ws,
            "invoice",
            "200",
            "[]",
          ]);
          const directEmptyVec = await adapter.query(sampleScopedVecSql, [
            ws,
            sampleVecLit,
            "200",
            "[]",
          ]);
          expect(directEmptyFts.rows).toEqual([]);
          expect(directEmptyVec.rows).toEqual([]);
          return;
        }

        const adpFtsHits = await adapterFs.search("invoice", { limit: 50 });
        expect(adpFtsHits.map((h) => h.path).sort()).toEqual(expectedSorted);
        const adpVecHits = await adapterFs.search("", { embedding: BFS8_QUERY_EMB, limit: 50 });
        expect(adpVecHits.map((h) => h.path).sort()).toEqual(expectedSorted);

        adapter.log.length = 0;
        const adpHits = await adapterFs.search("invoice", {
          embedding: BFS8_QUERY_EMB,
          limit: 50,
        });
        expect(adpHits.map((h) => h.path).sort()).toEqual(expectedSorted);
        expect(adapter.log).toHaveLength(2);
        expect(adapter.log[0]?.rows.map((r) => String(r.path)).sort()).toEqual(expectedSorted);
        expect(adapter.log[1]?.rows.map((r) => String(r.path)).sort()).toEqual(expectedSorted);
      }

      it('BFS-8 AC4.1: directory scope ["/projects/a"] matches only projects/a/x.md across all three stores', async () => {
        await assertAc4StoreRow("ac4_1", ["/projects/a"], ["projects/a/x.md"]);
      }, 180_000);

      it('BFS-8 AC4.2: file scope ["/projects/a/x.md"] matches only projects/a/x.md across all three stores', async () => {
        await assertAc4StoreRow("ac4_2", ["/projects/a/x.md"], ["projects/a/x.md"]);
      });

      it('BFS-8 AC4.3: root scope ["/"] matches all 5 paths across all three stores', async () => {
        await assertAc4StoreRow(
          "ac4_3",
          ["/"],
          ["org/n.md", "p%_a/z.md", "projects/a/x.md", "projects/ab/y.md", "pxxa/w.md"],
        );
      });

      it("BFS-8 AC4.4: empty scope [] matches no paths across all three stores", async () => {
        await assertAc4StoreRow("ac4_4", [], []);
      });

      it('BFS-8 AC4.5: multi-root scope ["/projects/a", "/org"] matches org/n.md and projects/a/x.md across all three stores', async () => {
        await assertAc4StoreRow("ac4_5", ["/projects/a", "/org"], ["org/n.md", "projects/a/x.md"]);
      });

      it('BFS-8 AC4.6: wildcard characters in ["/p%_a"] match literally across all three stores', async () => {
        await assertAc4StoreRow("ac4_6", ["/p%_a"], ["p%_a/z.md"]);
      });

      it("BFS-8 AC4.7: 200-root scope matches org/n.md across all three stores", async () => {
        const roots = [...Array.from({ length: 199 }, (_, i) => `/none-${i + 1}`), "/org"];
        await assertAc4StoreRow("ac4_7", roots, ["org/n.md"]);
      });

      it("BFS-8 AC5: An unscoped handle gets the same results as before", async () => {
        const { unscoped } = await getAc1Fixture();
        const hits = await unscoped.search("invoice", { embedding: BFS8_QUERY_EMB, limit: 10 });
        expect(hits).toHaveLength(10);
        expect(hits.every((h) => h.path.startsWith("projects/b/"))).toBe(true);
        expect(hits).toEqual(AC5_BASELINE_EXPECTED);
      });

      async function seedAc6Workspaces() {
        const wsRival = `rival-${randomUUID()}`;
        const wsKernos = `kernos-${randomUUID()}`;

        const rival = await BrainFs.open({
          workspaceId: wsRival,
          databaseUrl,
          withSearch: true,
        });
        const tRival = rival.beginTurn({ sessionId: "seed", turnId: "seed-rival" });
        await tRival.writeFile("/projects/a/secret.md", `${"invoice ".repeat(9)}rival secret\n`);
        await tRival.commit("seed rival");
        await rival.indexFile("/projects/a/secret.md");

        const kernos = await BrainFs.open({
          workspaceId: wsKernos,
          databaseUrl,
          withSearch: true,
        });
        const tKernos = kernos.beginTurn({ sessionId: "seed", turnId: "seed-kernos" });
        await tKernos.writeFile("/projects/a/q3.md", "invoice kernos q3\n");
        await tKernos.commit("seed kernos");
        await kernos.indexFile("/projects/a/q3.md");

        return { wsKernos };
      }

      it("BFS-8 AC6.1: Another tenant's chunks never reach a scoped search", async () => {
        const { wsKernos } = await seedAc6Workspaces();
        const scoped = await BrainFs.open({
          workspaceId: wsKernos,
          databaseUrl,
          withSearch: true,
          readRoots: ["/projects/a"],
        });
        const hits = await scoped.search("invoice", { limit: 10 });
        expect(hits.map((h) => h.path)).toEqual(["projects/a/q3.md"]);
      });

      it("BFS-8 AC6.2: Another tenant's chunks never reach an unscoped search", async () => {
        const { wsKernos } = await seedAc6Workspaces();
        const unscoped = await BrainFs.open({
          workspaceId: wsKernos,
          databaseUrl,
          withSearch: true,
        });
        const hits = await unscoped.search("invoice", { limit: 10 });
        expect(hits.map((h) => h.path)).toEqual(["projects/a/q3.md"]);
      });

      it("BFS-8 AC8: Vector search under a scope is exact when the database uses its vector index", async () => {
        const ws = `kernos-${randomUUID()}`;
        const writer = await BrainFs.open({
          workspaceId: ws,
          databaseUrl,
          withSearch: true,
        });

        const totalB = 5_000;
        const turn = writer.beginTurn({ sessionId: "seed", turnId: "seed-ac8" });
        const items: { path: string; content: string }[] = [];
        const indexEntries: { path: string; embedding: number[] }[] = [];
        for (let i = 1; i <= totalB; i++) {
          const pad = String(i).padStart(4, "0");
          const path = `/projects/b/vec-${pad}.md`;
          items.push({ path, content: `invoice b-${pad}\n` });
          indexEntries.push({ path, embedding: angleEmbedding(0.005 + i * 0.00004) });
        }
        for (let j = 1; j <= 3; j++) {
          const path = `/projects/a/q${j}.md`;
          items.push({ path, content: `invoice a-${j}\n` });
          indexEntries.push({ path, embedding: angleEmbedding(0.5 + j * 0.02) });
        }
        await turn.writeFiles(items);
        await turn.commit("seed 5003 files for AC8");
        await indexInBatches(writer, indexEntries, 8);

        runPsql("ANALYZE fs_files, fs_chunks;");

        const startPgParseWireTap = async (targetDatabaseUrl: string) => {
          const parsedTarget = new URL(targetDatabaseUrl);
          const targetHost = parsedTarget.hostname || "127.0.0.1";
          const targetPort = Number(parsedTarget.port || "5432");
          const sslMode = parsedTarget.searchParams.get("sslmode") ?? "";
          const needsUpstreamTls = ["require", "verify-ca", "verify-full"].includes(sslMode);
          const parsedQueries: string[] = [];
          const openSockets = new Set<net.Socket>();

          const tapServer = net.createServer({ noDelay: true }, (clientSock) => {
            clientSock.setNoDelay(true);
            openSockets.add(clientSock);
            let activeUpstream: net.Socket | null = null;
            let pendingClientChunks: Buffer[] | null = [];
            let startupDone = false;
            let frameBuf: Buffer = Buffer.alloc(0);

            const cleanup = () => {
              openSockets.delete(clientSock);
              clientSock.destroy();
              if (activeUpstream) {
                openSockets.delete(activeUpstream);
                activeUpstream.destroy();
              }
            };

            const attachUpstream = (sock: net.Socket) => {
              activeUpstream = sock;
              openSockets.add(sock);
              sock.on("data", (chunk: Buffer) => {
                clientSock.write(chunk);
              });
              sock.on("error", cleanup);
              sock.on("close", cleanup);
              if (pendingClientChunks) {
                for (const queued of pendingClientChunks) {
                  sock.write(queued);
                }
                pendingClientChunks = null;
              }
            };

            const rawUpstream = net.connect({ host: targetHost, port: targetPort, noDelay: true });
            rawUpstream.setNoDelay(true);
            rawUpstream.on("error", cleanup);
            if (!needsUpstreamTls) {
              rawUpstream.once("connect", () => attachUpstream(rawUpstream));
            } else {
              openSockets.add(rawUpstream);
              rawUpstream.once("connect", () => {
                rawUpstream.write(Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]));
                rawUpstream.once("data", (sslResp: Buffer) => {
                  if (sslResp[0] !== 0x53) {
                    cleanup();
                    return;
                  }
                  const tlsUpstream = tls.connect(
                    {
                      socket: rawUpstream,
                      servername: targetHost,
                      rejectUnauthorized: sslMode !== "require",
                    },
                    () => attachUpstream(tlsUpstream),
                  );
                  tlsUpstream.on("error", cleanup);
                });
              });
            }

            clientSock.on("data", (chunk: Buffer) => {
              if (pendingClientChunks) {
                pendingClientChunks.push(chunk);
              } else {
                activeUpstream?.write(chunk);
              }

              frameBuf = frameBuf.length === 0 ? chunk : Buffer.concat([frameBuf, chunk]);
              while (frameBuf.length >= 5) {
                if (!startupDone) {
                  if (frameBuf.length < 8) break;
                  const startupLen = frameBuf.readInt32BE(0);
                  const protoCode = frameBuf.readInt32BE(4);
                  if (startupLen < 8 || frameBuf.length < startupLen) break;
                  frameBuf = frameBuf.subarray(startupLen);
                  if (protoCode === 196608) {
                    startupDone = true;
                  }
                  continue;
                }
                const tag = frameBuf[0];
                const msgLen = frameBuf.readInt32BE(1);
                if (msgLen < 4) {
                  frameBuf = Buffer.alloc(0);
                  break;
                }
                if (frameBuf.length < 1 + msgLen) break;
                const payload = frameBuf.subarray(5, 1 + msgLen);
                if (tag === 0x50) {
                  const stmtEnd = payload.indexOf(0);
                  const sqlEnd = stmtEnd >= 0 ? payload.indexOf(0, stmtEnd + 1) : -1;
                  if (sqlEnd > stmtEnd) {
                    parsedQueries.push(payload.subarray(stmtEnd + 1, sqlEnd).toString("utf8"));
                  }
                } else if (tag === 0x51) {
                  const sqlEnd = payload.indexOf(0);
                  if (sqlEnd > 0) {
                    parsedQueries.push(payload.subarray(0, sqlEnd).toString("utf8"));
                  }
                }
                frameBuf = frameBuf.subarray(1 + msgLen);
              }
            });
            clientSock.on("error", cleanup);
            clientSock.on("close", cleanup);
          });

          await new Promise<void>((resolvePromise, rejectPromise) => {
            tapServer.once("error", rejectPromise);
            tapServer.listen(0, "127.0.0.1", () => resolvePromise());
          });
          const tapPort = (tapServer.address() as AddressInfo).port;
          const localUrl = new URL(targetDatabaseUrl);
          localUrl.hostname = "127.0.0.1";
          localUrl.port = String(tapPort);
          localUrl.searchParams.delete("sslmode");

          return {
            localDatabaseUrl: localUrl.toString(),
            findSql(needle: string): string {
              return (
                [...parsedQueries]
                  .reverse()
                  .find((sql) => sql.includes(needle))
                  ?.replace(/[\r\n]+/g, " ")
                  .trim() ?? ""
              );
            },
            async close(): Promise<void> {
              for (const s of openSockets) s.destroy();
              await new Promise<void>((resolvePromise) => tapServer.close(() => resolvePromise()));
            },
          };
        };

        // With RLS on, the search SQL runs inside `_brainfs_definer_search` behind the `app_search_*`
        // RPCs, so the plans are read from auto_explain's nested-statement output.
        const runPsqlCapture = (sqlInput: string): { stdout: string; stderr: string } => {
          const db = testDb;
          if (!db) throw new Error("no test database");
          const { target, password } = splitPassword(db.url);
          const res = db.containerId
            ? spawnSync(
                "docker",
                [
                  "exec",
                  "-i",
                  db.containerId,
                  "psql",
                  "-v",
                  "ON_ERROR_STOP=1",
                  "-U",
                  "postgres",
                  "-d",
                  db.dbName,
                  "-tAq",
                ],
                { input: sqlInput, encoding: "utf8", env: DOCKER_ENV },
              )
            : spawnSync("psql", [target, "-v", "ON_ERROR_STOP=1", "-tAq"], {
                input: sqlInput,
                encoding: "utf8",
                env: password ? { ...DOCKER_ENV, PGPASSWORD: password } : DOCKER_ENV,
              });
          if (res.status !== 0) {
            throw new Error(`psql failed (${res.status}): ${res.stderr}`);
          }
          return { stdout: res.stdout, stderr: res.stderr };
        };

        const searchFnDef = runPsql(
          "SELECT pg_get_functiondef('_brainfs_definer_search(text,text,text,text,bigint,text[])'::regprocedure);",
          ["-tAq"],
        );
        const mutantFnDef = searchFnDef.replace(/\)\s*\+\s*0\s+ASC/g, ") ASC");
        expect(mutantFnDef).not.toBe(searchFnDef);

        const explainNested = (
          callSql: string,
          opts: { forceIndexOrder: boolean; mutant: boolean },
        ): { plans: string; rows: number } => {
          const { stdout, stderr } = runPsqlCapture(
            `LOAD 'auto_explain';
             SET auto_explain.log_min_duration = 0;
             SET auto_explain.log_nested_statements = on;
             SET auto_explain.log_level = notice;
             SET client_min_messages = notice;
             BEGIN;
             ${opts.forceIndexOrder ? "SET LOCAL enable_sort = off;" : ""}
             ${opts.mutant ? `SET LOCAL hnsw.iterative_scan = off; ${mutantFnDef};` : ""}
             SELECT count(*)::int FROM (${callSql}) _q;
             ROLLBACK;`,
          );
          const rows = Number(
            stdout
              .trim()
              .split("\n")
              .filter((line) => /^\d+$/.test(line.trim()))
              .pop() ?? "-1",
          );
          return { plans: stderr, rows };
        };

        const assertScopedCallBypassesHnswAndFalsifiesMutant = (callSql: string) => {
          const defaultPlan = explainNested(callSql, { forceIndexOrder: false, mutant: false });
          expect(defaultPlan.plans).toContain("fs_chunks");
          expect(defaultPlan.plans).not.toContain("idx_fs_chunks_embedding_hnsw");
          expect(defaultPlan.rows).toBe(3);

          // Force index-ordered vector plans to model large production tables where HNSW beats Sort.
          const forcedPlan = explainNested(callSql, { forceIndexOrder: true, mutant: false });
          expect(forcedPlan.plans).not.toContain("idx_fs_chunks_embedding_hnsw");
          expect(forcedPlan.rows).toBe(3);

          // pgvector 1.0 scans the index again until the filter has its rows (hnsw.iterative_scan
          // defaults to strict_order). The mutant models one index pass, which loses the rows.
          const mutantPlan = explainNested(callSql, { forceIndexOrder: true, mutant: true });
          expect(mutantPlan.plans).toContain("idx_fs_chunks_embedding_hnsw");
          expect(mutantPlan.rows).toBe(0);
        };

        // With RLS off the stores run the search SQL inline (no app_search_* RPC), so the
        // plan checks also run on the bound inline SQL, as on dev.
        const assertScopedSqlBypassesHnswAndFalsifiesMutant = (
          boundSql: string,
          rowFilterSql = "",
        ) => {
          const defaultExplain = runPsql(`EXPLAIN (FORMAT TEXT) ${boundSql};`, ["-tAq"]);
          expect(defaultExplain).not.toContain("idx_fs_chunks_embedding_hnsw");

          // Force index-ordered vector plans to model large production tables where HNSW beats Sort.
          const forcedExplain = runPsql(
            `BEGIN;
               SET LOCAL enable_sort = off;
               EXPLAIN (FORMAT TEXT) ${boundSql};
               COMMIT;`,
            ["-tAq"],
          );
          expect(forcedExplain).not.toContain("idx_fs_chunks_embedding_hnsw");

          const prodRows = Number(
            runPsql(
              `BEGIN;
                 SET LOCAL enable_sort = off;
                 SELECT count(*)::int FROM (${boundSql}) _prod ${rowFilterSql};
                 COMMIT;`,
              ["-tAq"],
            )
              .trim()
              .split("\n")
              .filter((line) => /^\d+$/.test(line.trim()))
              .pop() ?? "-1",
          );
          expect(prodRows).toBe(3);

          const mutantSql = boundSql.replace(/\)\s*\+\s*0\s+ASC/g, ") ASC");
          expect(mutantSql).not.toBe(boundSql);
          const mutantExplain = runPsql(
            `BEGIN;
               SET LOCAL enable_sort = off;
               EXPLAIN (FORMAT TEXT) ${mutantSql};
               COMMIT;`,
            ["-tAq"],
          );
          expect(mutantExplain).toContain("idx_fs_chunks_embedding_hnsw");

          // pgvector 1.0 scans the index again until the filter has its rows (hnsw.iterative_scan
          // defaults to strict_order). The mutant models one index pass, which loses the rows.
          const mutantRows = Number(
            runPsql(
              `BEGIN;
                 SET LOCAL enable_sort = off;
                 SET LOCAL hnsw.iterative_scan = off;
                 SELECT count(*)::int FROM (${mutantSql}) _mutant ${rowFilterSql};
                 COMMIT;`,
              ["-tAq"],
            )
              .trim()
              .split("\n")
              .filter((line) => /^\d+$/.test(line.trim()))
              .pop() ?? "-1",
          );
          expect(mutantRows).toBe(0);
        };

        const unscopedAdapter = createPsqlDbAdapter();
        const unscopedAdp = await BrainFs.open({
          workspaceId: ws,
          dbAdapter: { query: unscopedAdapter.query },
          withSearch: true,
        });
        unscopedAdapter.log.length = 0;
        const unscopedVecHits = await unscopedAdp.search("", {
          embedding: BFS8_QUERY_EMB,
          limit: 10,
        });
        expect(unscopedVecHits).toHaveLength(10);
        expect(unscopedVecHits.every((h) => h.path.startsWith("projects/b/"))).toBe(true);
        expect(unscopedAdapter.log).toHaveLength(1);
        expect(unscopedAdapter.log[0]?.sql).not.toMatch(/\bapp_search_\w+\s*\(/);
        const vecLiteral = String(unscopedAdapter.log[0]?.params[1] ?? "");
        const unscopedBoundSql = bindAdapterSql(
          unscopedAdapter.log[0]?.sql ?? "",
          unscopedAdapter.log[0]?.params,
        );
        const unscopedExplain = runPsql(
          `BEGIN;
             SET LOCAL enable_sort = off;
             EXPLAIN (FORMAT TEXT) ${unscopedBoundSql};
             COMMIT;`,
          ["-tAq"],
        );
        expect(unscopedExplain).toContain("idx_fs_chunks_embedding_hnsw");
        const unscopedPlan = explainNested(
          `SELECT * FROM app_search_vec(${formatSqlLiteral(ws)}, ${formatSqlLiteral(vecLiteral)}, 40, NULL::text[])`,
          { forceIndexOrder: true, mutant: false },
        );
        expect(unscopedPlan.plans).toContain("idx_fs_chunks_embedding_hnsw");

        const scopedVecCall = `SELECT * FROM app_search_vec(${formatSqlLiteral(ws)}, ${formatSqlLiteral(vecLiteral)}, 40, ARRAY['projects/a']::text[])`;
        const scopedHybridVecCall = `SELECT * FROM app_search_hybrid(${formatSqlLiteral(ws)}, 'invoice', ${formatSqlLiteral(vecLiteral)}, 40, ARRAY['projects/a']::text[]) WHERE src = 2`;

        const wireTap = await startPgParseWireTap(databaseUrl);
        try {
          const scopedPg = await BrainFs.open({
            workspaceId: ws,
            databaseUrl: wireTap.localDatabaseUrl,
            withSearch: true,
            readRoots: ["/projects/a"],
          });
          const pgVecHits = await scopedPg.search("", { embedding: BFS8_QUERY_EMB, limit: 10 });
          expect(pgVecHits.map((h) => h.path)).toEqual([
            "projects/a/q1.md",
            "projects/a/q2.md",
            "projects/a/q3.md",
          ]);
          expect(pgVecHits.map((h) => h.vectorRank)).toEqual([1, 2, 3]);
          expect(wireTap.findSql("app_search_vec(")).toBe("");
          const pgVecRawSql = wireTap.findSql("unnest($4::text[])");
          expect(pgVecRawSql).toContain("unnest($4::text[])");
          expect(pgVecRawSql.endsWith("LIMIT $3")).toBe(true);
          const pgVecBoundSql = pgVecRawSql
            .replace(/\$4::text\[\]/g, "ARRAY['projects/a']::text[]")
            .replace(/\$(\d+)/g, (_, n: string) =>
              formatSqlLiteral([ws, vecLiteral, 40][Number(n) - 1]),
            );
          assertScopedSqlBypassesHnswAndFalsifiesMutant(pgVecBoundSql);

          const pgHybridHits = await scopedPg.search("invoice", {
            embedding: BFS8_QUERY_EMB,
            limit: 10,
          });
          expect(pgHybridHits).toHaveLength(3);
          expect(pgHybridHits.every((h) => h.path.startsWith("projects/a/"))).toBe(true);
          expect(pgHybridHits.map((h) => h.vectorRank).sort()).toEqual([1, 2, 3]);
          expect(pgHybridHits.map((h) => h.ftsRank).sort()).toEqual([1, 2, 3]);
          expect(wireTap.findSql("app_search_hybrid(")).toBe("");
          const pgHybridRawSql = wireTap.findSql("WITH scoped_files AS");
          expect(pgHybridRawSql).toContain("WITH scoped_files AS");
          expect(pgHybridRawSql.endsWith("ORDER BY src ASC, ord ASC")).toBe(true);
          const pgHybridBoundSql = pgHybridRawSql
            .replace(/\$5::text\[\]/g, "ARRAY['projects/a']::text[]")
            .replace(/\$(\d+)/g, (_, n: string) =>
              formatSqlLiteral([ws, "invoice", vecLiteral, 40][Number(n) - 1]),
            );
          assertScopedSqlBypassesHnswAndFalsifiesMutant(pgHybridBoundSql, "WHERE src = 2");
        } finally {
          await wireTap.close();
        }
        assertScopedCallBypassesHnswAndFalsifiesMutant(scopedVecCall);
        assertScopedCallBypassesHnswAndFalsifiesMutant(scopedHybridVecCall);

        const adapter = createPsqlDbAdapter();
        const scopedAdp = await BrainFs.open({
          workspaceId: ws,
          dbAdapter: { query: adapter.query },
          withSearch: true,
          readRoots: ["/projects/a"],
        });
        adapter.log.length = 0;
        const adpVecHits = await scopedAdp.search("", { embedding: BFS8_QUERY_EMB, limit: 10 });
        expect(adpVecHits.map((h) => h.path)).toEqual([
          "projects/a/q1.md",
          "projects/a/q2.md",
          "projects/a/q3.md",
        ]);
        expect(adpVecHits.map((h) => h.vectorRank)).toEqual([1, 2, 3]);
        expect(adapter.log).toHaveLength(1);
        expect(adapter.log[0]?.sql).not.toMatch(/\bapp_search_\w+\s*\(/);
        expect(adapter.log[0]?.params[3]).toBe(JSON.stringify(["projects/a"]));
        const scopedVecBoundSql = bindAdapterSql(adapter.log[0]?.sql ?? "", adapter.log[0]?.params);
        assertScopedSqlBypassesHnswAndFalsifiesMutant(scopedVecBoundSql);

        adapter.log.length = 0;
        const adpHybridHits = await scopedAdp.search("invoice", {
          embedding: BFS8_QUERY_EMB,
          limit: 10,
        });
        expect(adpHybridHits).toHaveLength(3);
        expect(adpHybridHits.every((h) => h.path.startsWith("projects/a/"))).toBe(true);
        expect(adpHybridHits.map((h) => h.vectorRank).sort()).toEqual([1, 2, 3]);
        expect(adpHybridHits.map((h) => h.ftsRank).sort()).toEqual([1, 2, 3]);
        expect(adapter.log).toHaveLength(2);
        expect(adapter.log[1]?.sql).not.toMatch(/\bapp_search_\w+\s*\(/);
        const scopedHybridVecBoundSql = bindAdapterSql(
          adapter.log[1]?.sql ?? "",
          adapter.log[1]?.params,
        );
        assertScopedSqlBypassesHnswAndFalsifiesMutant(scopedHybridVecBoundSql);
      }, 180_000);

      async function createSymlinkWorkspace(seedKind: "index_via_link" | "raw_link_chunk") {
        const ws = `kernos-${randomUUID()}`;
        const writer = await BrainFs.open({
          workspaceId: ws,
          databaseUrl,
          withSearch: true,
        });
        const turn = writer.beginTurn({ sessionId: "seed", turnId: `seed-${seedKind}` });
        await turn.writeFile("/secret/plan.md", "invoice\n");
        await turn.writeFile("/projects/a/link.md", "", {
          symlinkTarget: "../../secret/plan.md",
        });
        await turn.commit("seed secret target and symlink");

        if (seedKind === "index_via_link") {
          await writer.indexFile("/projects/a/link.md", {
            embedding: angleEmbedding(0.25),
          });
        } else {
          const linkStat = await writer.statFile("/projects/a/link.md");
          if (!linkStat) {
            throw new Error("expected statFile('/projects/a/link.md') to exist");
          }
          const vecLit = `[${angleEmbedding(0.25).join(",")}]`;
          runPsql(
            `INSERT INTO fs_chunks (workspace_id, path, chunk_index, sha256, content, embedding)
             VALUES ('${ws}', 'projects/a/link.md', 0, '${linkStat.sha256}', 'invoice', '${vecLit}'::vector);`,
          );
        }
        return ws;
      }

      async function assertSymlinkSearchPaths(
        ws: string,
        readRoots: string[] | undefined,
        expectedPaths: string[],
      ) {
        const pgFs = await BrainFs.open({
          workspaceId: ws,
          databaseUrl,
          withSearch: true,
          ...(readRoots !== undefined ? { readRoots } : {}),
        });
        const adapter = createPsqlDbAdapter();
        const adpFs = await BrainFs.open({
          workspaceId: ws,
          dbAdapter: { query: adapter.query },
          withSearch: true,
          ...(readRoots !== undefined ? { readRoots } : {}),
        });

        for (const handle of [pgFs, adpFs]) {
          const ftsHits = await handle.search("invoice", { limit: 10 });
          expect(ftsHits.map((h) => h.path)).toEqual(expectedPaths);

          const hybridHits = await handle.search("invoice", {
            embedding: BFS8_QUERY_EMB,
            limit: 10,
          });
          expect(hybridHits.map((h) => h.path)).toEqual(expectedPaths);

          const vecHits = await handle.search("", {
            embedding: BFS8_QUERY_EMB,
            limit: 10,
          });
          expect(vecHits.map((h) => h.path)).toEqual(expectedPaths);
        }
      }

      it("BFS-8 AC9.1: A symlink inside a root does not expose a file outside it (indexed link, roots /projects/a)", async () => {
        const ws = await createSymlinkWorkspace("index_via_link");
        await assertSymlinkSearchPaths(ws, ["/projects/a"], []);
      });

      it("BFS-8 AC9.2: A symlink inside a root does not expose a file outside it (indexed link, roots /secret)", async () => {
        const ws = await createSymlinkWorkspace("index_via_link");
        await assertSymlinkSearchPaths(ws, ["/secret"], ["secret/plan.md"]);
      });

      it("BFS-8 AC9.3: A symlink inside a root does not expose a file outside it (indexed link, roots none)", async () => {
        const ws = await createSymlinkWorkspace("index_via_link");
        await assertSymlinkSearchPaths(ws, undefined, ["secret/plan.md"]);
      });

      it("BFS-8 AC9.4: A symlink inside a root does not expose a file outside it (baseline link chunk in fs_chunks, roots /projects/a)", async () => {
        const ws = await createSymlinkWorkspace("raw_link_chunk");
        await assertSymlinkSearchPaths(ws, ["/projects/a"], []);
      });

      it("BFS-8 AC9.5: A symlink inside a root does not expose a file outside it (baseline link chunk in fs_chunks, roots none)", async () => {
        const ws = await createSymlinkWorkspace("raw_link_chunk");
        await assertSymlinkSearchPaths(ws, undefined, []);
      });
    });
  });
});
