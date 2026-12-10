import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrainFs, BrainFsSdkError, MountVfsProbe } from "@braingrid/brainfs";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

async function seedVirtualShellWorkspace() {
  const fs = await BrainFs.open({ workspaceId: "kernos" });
  const seed = fs.beginTurn({ sessionId: "seed", turnId: "seed-shell" });
  const rows = ["id,name,score"];
  for (let i = 1; i <= 50; i += 1) {
    rows.push(`${i},item-${i},${i * 10}`);
  }
  await seed.writeFile("data.csv", `${rows.join("\n")}\n`);
  await seed.writeFile("src/main.ts", 'export const greeting = "hello";\n');
  await seed.commit("seed shell workspace");
  return fs;
}

describe("BrainFS SDK and core unit contracts", () => {
  it("BFS-1 AC8: Projected domain files read and write through their provider without writing raw fs_blobs rows", async () => {
    const hostMap = new Map<string, Buffer>([
      ["task-1.md", Buffer.from("# Task 1\nstatus: open\n")],
    ]);
    const writeCalls: Array<{ subPath: string; text: string }> = [];

    const fs = await BrainFs.open({
      workspaceId: "kernos",
      projections: [
        {
          kind: "provider",
          prefix: "/.domain/tasks",
          writable: true,
          list: () =>
            Array.from(hostMap.entries()).map(([sub, buf]) => ({
              path: `/.domain/tasks/${sub}`,
              byteSize: buf.byteLength,
              mode: 0o644,
              writable: true,
              executable: false,
            })),
          read: (subPath) => hostMap.get(subPath) ?? null,
          write: (subPath, bytes) => {
            hostMap.set(subPath, Buffer.from(bytes));
            writeCalls.push({ subPath, text: bytes.toString("utf8") });
          },
        },
      ],
    });

    const initial = await fs.readText("/.domain/tasks/task-1.md");
    expect(initial).toBe("# Task 1\nstatus: open\n");

    const commitOutcome = await fs.writeFile(
      "/.domain/tasks/task-1.md",
      "# Task 1\nstatus: in_progress\n",
    );
    expect(commitOutcome).toBeNull();
    expect(writeCalls).toEqual([{ subPath: "task-1.md", text: "# Task 1\nstatus: in_progress\n" }]);

    const updated = await fs.readText("/.domain/tasks/task-1.md");
    expect(updated).toBe("# Task 1\nstatus: in_progress\n");

    const persistedFiles = await fs.listFiles();
    const underDomain = persistedFiles.filter((f) => f.path.startsWith(".domain/tasks"));
    expect(underDomain).toHaveLength(0);
  });

  describe("R4: Virtual Bash pipelines and K5 execution caps", () => {
    it("BFS-1 AC6.1: rg -n \"export\" src/ | awk -F':' '{print $1}'", async () => {
      const fs = await seedVirtualShellWorkspace();
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac6-1" });
      const res = await turn.exec(`rg -n "export" src/ | awk -F':' '{print $1}'`);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("src/main.ts");
    });

    it("BFS-1 AC6.2: jq -c '.items | length' <<< '{\"items\":[1,2,3]}'", async () => {
      const fs = await seedVirtualShellWorkspace();
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac6-2" });
      const res = await turn.exec(`jq -c '.items | length' <<< '{"items":[1,2,3]}'`);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("3");
    });

    it("BFS-1 AC6.3: while true; do :; done", async () => {
      const fs = await seedVirtualShellWorkspace();
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac6-3" });
      const res = await turn.exec("while true; do :; done");
      expect(res.exitCode).toBe(124);
      expect(res.stderr.toLowerCase()).toMatch(/loop|fuel|limit/);
    });

    it('BFS-1 AC6.4: yes "x" | head -c 20000000', async () => {
      const fs = await seedVirtualShellWorkspace();
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac6-4" });
      const res = await turn.exec('yes "x" | head -c 20000000');
      expect(res.exitCode).toBe(124);
      expect(res.stderr.toLowerCase()).toMatch(/output|memory|limit/);
    });
  });

  it("BFS-1 AC9: Executable projected tool prints --help locally and runs on the host with zero secret leakage", async () => {
    const secret = "HOST_ONLY_TOKEN_99";
    const invocations: Array<Record<string, unknown>> = [];

    const fs = await BrainFs.open({
      workspaceId: "kernos",
      projections: [
        {
          kind: "tool",
          prefix: "/.tools/search_docs",
          description: "Search internal product docs on the host",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Search query string" },
              limit: { type: "integer", description: "Maximum results" },
            },
            required: ["query"],
          },
          invoke: (args) => {
            invocations.push(args);
            // Host closure uses `secret` on the host side without returning or exposing it.
            const authOk = secret.startsWith("HOST_ONLY");
            return {
              status: "json",
              output: {
                authenticatedOnHost: authOk,
                args,
                matches: ["docs/streaming.md"],
              },
            };
          },
        },
      ],
    });

    const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac9" });

    const envRes = await turn.exec("env");
    expect(envRes.exitCode).toBe(0);
    expect(envRes.stdout).not.toContain(secret);

    const fileRes = await turn.readText("/.tools/search_docs");
    expect(fileRes).not.toContain(secret);

    const helpRes = await turn.exec("/.tools/search_docs --help");
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("Usage: /.tools/search_docs");
    expect(helpRes.stdout).toContain("--query");
    expect(helpRes.stdout).toContain("--limit");
    expect(invocations).toHaveLength(0);

    const callRes = await turn.exec("/.tools/search_docs --query 'streaming' --limit=1");
    expect(callRes.exitCode).toBe(0);
    expect(invocations).toEqual([{ query: "streaming", limit: 1 }]);
    const parsed = JSON.parse(callRes.stdout.trim()) as {
      args: Record<string, unknown>;
      matches: string[];
    };
    expect(parsed.args).toEqual({ query: "streaming", limit: 1 });
    expect(parsed.matches).toEqual(["docs/streaming.md"]);
    expect(callRes.stdout).not.toContain(secret);
  });

  it("BFS-1 AC15: Concurrent opens coalesce to one fetch, open handles keep their snapshot across remote updates, and unchanged digests preserve mtime", async () => {
    const d1Bytes = Buffer.from("export const version = 'v1-snapshot';\n");
    const d2Bytes = Buffer.from("export const version = 'v2-remote-sse';\n");
    const d1 = createHash("sha256").update(d1Bytes).digest("hex");
    const d2 = createHash("sha256").update(d2Bytes).digest("hex");

    const vfs = new MountVfsProbe(
      "kernos",
      {
        maxOpenFiles: 64,
        maxRamBytes: 1024 * 1024,
        maxCacheBytes: 4 * 1024 * 1024,
        maxInflightFetches: 16,
      },
      35,
    );
    vfs.putRemoteBlob(d1, d1Bytes);
    vfs.putRemoteBlob(d2, d2Bytes);

    const t1 = 1_700_000_000_000;
    vfs.seedFile({
      path: "/src/lib.rs",
      sha256: d1,
      byteSize: d1Bytes.byteLength,
      commitId: 1,
      mtimeNs: t1,
    });

    const opened = await Promise.all(
      Array.from({ length: 16 }, () => vfs.openFile("/src/lib.rs", false)),
    );
    const firstOpened = opened[0];
    if (!firstOpened) {
      throw new Error("expected first opened handle");
    }
    expect(vfs.fetchCount()).toBe(1);
    expect(firstOpened.flags).toEqual({ keepCache: true, directIo: false });

    const fd1 = firstOpened.fh;
    for (const item of opened.slice(1)) {
      vfs.releaseHandle(item.fh);
    }

    const remoteCommit = {
      commitId: 2,
      workspaceId: "kernos",
      sessionId: "remote-turn",
      turnId: "t2",
      message: "update src/lib.rs to d2",
      createdAt: new Date().toISOString(),
      changes: [
        {
          commitId: 2,
          workspaceId: "kernos",
          path: "src/lib.rs",
          previousPath: null,
          op: "write",
          sha256: d2,
          previousSha256: d1,
          mode: 0o644,
          symlinkTarget: null,
          byteSize: d2Bytes.byteLength,
        },
      ],
    };
    vfs.applyCommitEvent(remoteCommit, t1 + 5_000_000);

    // Reader 1 still sees exact d1 snapshot until fd1 is released
    expect(vfs.readHandle(fd1, 0, 1024).toString("utf8")).toBe(d1Bytes.toString("utf8"));

    const mtimeAfterD2 = vfs.statNode("/src/lib.rs").mtimeNs;
    expect(mtimeAfterD2).toBeGreaterThan(t1);

    const freshOpen = await vfs.openFile("/src/lib.rs", false);
    expect(vfs.readHandle(freshOpen.fh, 0, 1024).toString("utf8")).toBe(d2Bytes.toString("utf8"));

    // Subsequent resync of unchanged digest d2 leaves mtime unchanged (monotonic, digest-gated)
    vfs.applyCommitEvent(remoteCommit, t1 + 99_000_000);
    expect(vfs.statNode("/src/lib.rs").mtimeNs).toBe(mtimeAfterD2);

    vfs.releaseHandle(fd1);
    vfs.releaseHandle(freshOpen.fh);
  });

  describe("R10: Mount handle, byte, and inflight fetch budgets", () => {
    it("BFS-1 AC18.1: opening a 5th file while 4 handles remain open", async () => {
      const vfs = new MountVfsProbe("kernos", {
        maxOpenFiles: 4,
        maxRamBytes: 65536,
        maxCacheBytes: 131072,
        maxInflightFetches: 2,
      });
      for (let i = 1; i <= 5; i += 1) {
        const buf = Buffer.from(`file-${i}`);
        const sha = createHash("sha256").update(buf).digest("hex");
        vfs.putRemoteBlob(sha, buf);
        vfs.seedFile({
          path: `/f${i}.txt`,
          sha256: sha,
          byteSize: buf.byteLength,
          commitId: 1,
          mtimeNs: 1000,
        });
      }

      const fhs: number[] = [];
      for (let i = 1; i <= 4; i += 1) {
        const { fh } = await vfs.openFile(`/f${i}.txt`);
        fhs.push(fh);
      }

      await expect(vfs.openFile("/f5.txt")).rejects.toMatchObject({
        name: "BrainFsSdkError",
        code: "EMFILE",
      });

      const firstFh = fhs[0];
      if (firstFh === undefined) {
        throw new Error("expected first handle");
      }
      vfs.releaseHandle(firstFh);
      const recovered = await vfs.openFile("/f5.txt");
      expect(recovered.fh).toBeGreaterThan(0);
      vfs.releaseHandle(recovered.fh);
      for (const fh of fhs.slice(1)) {
        vfs.releaseHandle(fh);
      }
    });

    it("BFS-1 AC18.2: pinning dirty or open snapshots exceeding 65536 RAM bytes", async () => {
      const vfs = new MountVfsProbe("kernos", {
        maxOpenFiles: 4,
        maxRamBytes: 65536,
        maxCacheBytes: 131072,
        maxInflightFetches: 2,
      });
      const b1 = Buffer.alloc(40_000, 0x61);
      const b2 = Buffer.alloc(40_000, 0x62);
      const s1 = createHash("sha256").update(b1).digest("hex");
      const s2 = createHash("sha256").update(b2).digest("hex");
      vfs.putRemoteBlob(s1, b1);
      vfs.putRemoteBlob(s2, b2);
      vfs.seedFile({
        path: "/big1.bin",
        sha256: s1,
        byteSize: b1.byteLength,
        commitId: 1,
        mtimeNs: 1000,
      });
      vfs.seedFile({
        path: "/big2.bin",
        sha256: s2,
        byteSize: b2.byteLength,
        commitId: 1,
        mtimeNs: 1000,
      });

      const first = await vfs.openFile("/big1.bin");
      await expect(vfs.openFile("/big2.bin")).rejects.toMatchObject({
        name: "BrainFsSdkError",
        code: "ENOSPC",
      });

      vfs.releaseHandle(first.fh);
      const second = await vfs.openFile("/big2.bin");
      expect(second.fh).toBeGreaterThan(0);
      vfs.releaseHandle(second.fh);
    });

    it("BFS-1 AC18.3: starting a 3rd uncached non-blocking open while 2 are in flight", async () => {
      const vfs = new MountVfsProbe(
        "kernos",
        {
          maxOpenFiles: 4,
          maxRamBytes: 65536,
          maxCacheBytes: 131072,
          maxInflightFetches: 2,
        },
        80,
      );
      for (let i = 1; i <= 3; i += 1) {
        const buf = Buffer.from(`uncached-blob-${i}`);
        const sha = createHash("sha256").update(buf).digest("hex");
        vfs.putRemoteBlob(sha, buf);
        vfs.seedFile({
          path: `/slow-${i}.txt`,
          sha256: sha,
          byteSize: buf.byteLength,
          commitId: 1,
          mtimeNs: 1000,
        });
      }

      const p1 = vfs.openFile("/slow-1.txt");
      const p2 = vfs.openFile("/slow-2.txt");
      // Allow the first 2 opens to enter their async blob fetches and hold the 2 inflight permits
      await new Promise((r) => setTimeout(r, 15));

      await expect(vfs.openFile("/slow-3.txt")).rejects.toMatchObject({
        name: "BrainFsSdkError",
        code: "EAGAIN",
      });

      const [r1, r2] = await Promise.all([p1, p2]);
      const r3 = await vfs.openFile("/slow-3.txt");
      expect(r3.fh).toBeGreaterThan(0);
      vfs.releaseHandle(r1.fh);
      vfs.releaseHandle(r2.fh);
      vfs.releaseHandle(r3.fh);
    });
  });

  describe("R11: Extended attributes user.brainfs.* and K4 bounds", () => {
    const sha64 = "a".repeat(64);

    function createSeededXattrProbe(): MountVfsProbe {
      const vfs = new MountVfsProbe("kernos", {
        maxOpenFiles: 16,
        maxRamBytes: 1024 * 1024,
        maxCacheBytes: 4 * 1024 * 1024,
        maxInflightFetches: 4,
      });
      vfs.seedFile({
        path: "/src/app.ts",
        sha256: sha64,
        byteSize: 128,
        commitId: 7,
        mtimeNs: 2000,
      });
      return vfs;
    }

    it("BFS-1 AC19.1: listxattr with size 0", () => {
      const vfs = createSeededXattrProbe();
      const sizeReply = vfs.listxattr("/src/app.ts", 0);
      expect(sizeReply.kind).toBe("size");
      const fullReply = vfs.listxattr("/src/app.ts", 512);
      expect(fullReply.kind).toBe("data");
      if (fullReply.kind === "data") {
        expect(sizeReply.size).toBe(fullReply.size);
        expect(fullReply.names).toEqual([
          "user.brainfs.sha256",
          "user.brainfs.commit_id",
          "user.brainfs.dirty",
          "user.brainfs.tier",
          "user.brainfs.claim",
        ]);
      }
    });

    it('BFS-1 AC19.2: getxattr("user.brainfs.sha256", size = 64)', () => {
      const vfs = createSeededXattrProbe();
      const res = vfs.getxattr("/src/app.ts", "user.brainfs.sha256", 64);
      expect(res).toEqual({ kind: "data", size: 64, utf8: sha64 });
      expect(vfs.getxattr("/src/app.ts", "user.brainfs.commit_id", 16)).toEqual({
        kind: "data",
        size: 1,
        utf8: "7",
      });
      expect(vfs.getxattr("/src/app.ts", "user.brainfs.dirty", 16)).toEqual({
        kind: "data",
        size: 5,
        utf8: "false",
      });
      expect(vfs.getxattr("/src/app.ts", "user.brainfs.tier", 16)).toEqual({
        kind: "data",
        size: 6,
        utf8: "inline",
      });
    });

    it('BFS-1 AC19.3: getxattr("user.brainfs.sha256", size = 8)', () => {
      const vfs = createSeededXattrProbe();
      expect(() => vfs.getxattr("/src/app.ts", "user.brainfs.sha256", 8)).toThrowError(
        BrainFsSdkError,
      );
      try {
        vfs.getxattr("/src/app.ts", "user.brainfs.sha256", 8);
      } catch (err) {
        expect((err as BrainFsSdkError).code).toBe("ERANGE");
      }
    });

    it("BFS-1 AC19.4: getxattr on a synthetic attribute exceeding 65536 bytes (K4)", () => {
      const vfs = createSeededXattrProbe();
      vfs.setCustomXattr("/src/app.ts", "user.brainfs.synthetic_large", Buffer.alloc(65_537, 0x78));
      try {
        vfs.getxattr("/src/app.ts", "user.brainfs.synthetic_large", 131_072);
        expect.unreachable("expected E2BIG");
      } catch (err) {
        expect(err).toBeInstanceOf(BrainFsSdkError);
        expect((err as BrainFsSdkError).code).toBe("E2BIG");
      }
    });
  });

  it("BFS-1 AC22: Package manifest and Cargo lockfile contain zero runtime npm dependencies and zero OpenSSL crates", () => {
    const pkgRaw = readFileSync(resolve(REPO_ROOT, "packages/brainfs/package.json"), "utf8");
    const pkg = JSON.parse(pkgRaw) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);

    const cargoLock = readFileSync(resolve(REPO_ROOT, "Cargo.lock"), "utf8");
    expect(cargoLock).not.toMatch(/name\s*=\s*"openssl-sys"/);
    expect(cargoLock).not.toMatch(/name\s*=\s*"native-tls"/);
  });

  it("BFS-7: Batch readFiles and writeFiles preserve overlay isolation, symlink resolution, and CAS semantics", async () => {
    const fs = await BrainFs.open({ workspaceId: "kernos" });
    const seed = fs.beginTurn({ sessionId: "s-batch", turnId: "t-batch-1" });
    await seed.writeFiles([
      { path: "pkg/a.ts", content: "export const a = 1;\n" },
      { path: "pkg/b.ts", content: "export const b = 2;\n" },
    ]);
    await seed.writeSymlink("pkg/link_a.ts", "a.ts");
    await seed.commit("seed batch unit");

    const baseReads = await fs.readFiles(["pkg/b.ts", "pkg/link_a.ts", "pkg/a.ts"]);
    expect(baseReads.map((x) => x.toString("utf8"))).toEqual([
      "export const b = 2;\n",
      "export const a = 1;\n",
      "export const a = 1;\n",
    ]);

    const t2 = fs.beginTurn({ sessionId: "s-batch", turnId: "t-batch-2" });
    const turnReadsBefore = await t2.readFiles(["pkg/a.ts", "pkg/b.ts"]);
    expect(turnReadsBefore.map((x) => x.toString("utf8"))).toEqual([
      "export const a = 1;\n",
      "export const b = 2;\n",
    ]);

    // Concurrent external modification to pkg/a.ts must trigger CAS conflict on t2 commit
    await fs.writeFile("pkg/a.ts", "export const a = 999;\n", {
      sessionId: "intruder",
      turnId: "intruder-1",
    });

    await t2.writeFiles([{ path: "pkg/a.ts", content: "export const a = 3;\n" }]);
    const overlayRead = await t2.readFiles(["pkg/a.ts", "pkg/link_a.ts"]);
    expect(overlayRead.map((x) => x.toString("utf8"))).toEqual([
      "export const a = 3;\n",
      "export const a = 3;\n",
    ]);

    await expect(t2.commit("must conflict on pkg/a.ts")).rejects.toMatchObject({
      code: "cas_conflict",
    });
  });

  it("BFS-7: Blind writeFile, writeFiles, deleteFile, and renameFile snapshot stage-time base digests (RB5)", async () => {
    const fs = await BrainFs.open({ workspaceId: "kernos" });
    const seed = fs.beginTurn({ sessionId: "s-rb5", turnId: "t-rb5-seed" });
    await seed.writeFiles([
      { path: "rb5/w.txt", content: "v1-w\n" },
      { path: "rb5/batch.txt", content: "v1-batch\n" },
      { path: "rb5/del.txt", content: "v1-del\n" },
      { path: "rb5/src.txt", content: "v1-src\n" },
      { path: "rb5/dst.txt", content: "v1-dst\n" },
    ]);
    await seed.commit("seed rb5");

    // 1. Blind writeFile (never called readFile first) must reject external edit between stage and commit
    const tw = fs.beginTurn({ sessionId: "s-rb5", turnId: "t-rb5-write" });
    await tw.writeFile("rb5/w.txt", "turn-w\n");
    await fs.writeFile("rb5/w.txt", "external-w\n", { sessionId: "ext", turnId: "ext-1" });
    await expect(tw.commit("blind write conflict")).rejects.toMatchObject({
      code: "cas_conflict",
    });

    // 2. Blind writeFiles must reject external edit between stage and commit
    const tb = fs.beginTurn({ sessionId: "s-rb5", turnId: "t-rb5-batch" });
    await tb.writeFiles([{ path: "rb5/batch.txt", content: "turn-batch\n" }]);
    await fs.writeFile("rb5/batch.txt", "external-batch\n", { sessionId: "ext", turnId: "ext-2" });
    await expect(tb.commit("blind batch conflict")).rejects.toMatchObject({
      code: "cas_conflict",
    });

    // 3. Blind deleteFile must reject external edit between stage and commit
    const td = fs.beginTurn({ sessionId: "s-rb5", turnId: "t-rb5-del" });
    await td.deleteFile("rb5/del.txt");
    await fs.writeFile("rb5/del.txt", "external-del\n", { sessionId: "ext", turnId: "ext-3" });
    await expect(td.commit("blind delete conflict")).rejects.toMatchObject({
      code: "cas_conflict",
    });

    // 4. Blind renameFile must reject external edit to target path between stage and commit
    const tr = fs.beginTurn({ sessionId: "s-rb5", turnId: "t-rb5-ren" });
    await tr.renameFile("rb5/src.txt", "rb5/dst.txt");
    await fs.writeFile("rb5/dst.txt", "external-dst\n", { sessionId: "ext", turnId: "ext-4" });
    await expect(tr.commit("blind rename target conflict")).rejects.toMatchObject({
      code: "cas_conflict",
    });
  });
});
