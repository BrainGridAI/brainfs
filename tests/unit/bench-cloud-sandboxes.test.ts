import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const BENCH_SCRIPT_PATH = resolve(REPO_ROOT, "scripts/bench-cloud-sandboxes.mjs");

interface CleanupStats {
  pending: number;
  failed: number;
  errors: string[];
  snapshotsDeleted: number;
  vercelSandboxesStopped: number;
  modalSandboxesTerminated: number;
  modalVolumesClosed: number;
  modalClientsClosed: number;
  containersRemoved: number;
  tunnelsStopped: number;
  gatewaysClosed: number;
  localMountsUnmounted: number;
  workspacesDeleted: number;
}

interface CleanupTracker {
  register: (
    label: string,
    fn: () => Promise<void> | void,
    counterKey?: string | null,
  ) => () => Promise<void>;
  acquire: <T>(
    label: string,
    createFn: () => Promise<T> | T,
    releaseFn: (resource: T) => Promise<void> | void,
    counterKey?: string | null,
  ) => Promise<{ resource: T; release: () => Promise<void> }>;
  drainAll: () => Promise<void>;
  trackInFlight: <T>(factory: () => Promise<T> | T) => Promise<T>;
  assertAlive: () => void;
  isShuttingDown: () => boolean;
  stats: CleanupStats;
}

interface BenchCloudModule {
  printHelp: (writeFn?: (text: string) => void) => void;
  parseArgs: (argv: string[]) => Record<string, unknown>;
  formatLatencyMs: (ms: number) => number;
  createCleanupTracker: () => CleanupTracker;
  benchAsync: (
    iters: number,
    warmup: number,
    fn: (seq: number, tag: string) => Promise<void> | void,
  ) => Promise<{ p50: number; p95: number; samples: number[] }>;
  buildInGuestNodeBench: (iters: number, warmup: number, batchIters: number) => string;
  buildInGuestPythonBench: (iters: number, warmup: number, batchIters: number) => string;
  startPostgresContainer: (
    cleanup: CleanupTracker,
    deps?: {
      execFile?: (
        file: string,
        args: string[],
        opts?: Record<string, unknown>,
      ) => Promise<{ stdout: string; stderr: string }>;
      sleep?: (ms: number) => Promise<void>;
      timeoutMs?: number;
      pollIntervalMs?: number;
    },
  ) => Promise<{ cid: string; name: string; releasePg: () => Promise<void>; url: string }>;
  deleteBenchmarkWorkspaces: (
    databaseUrl: string,
    workspaceIds: string[],
    ClientCtor?: new (opts: {
      connectionString: string;
    }) => {
      connect: () => Promise<void>;
      query: (sql: string, params?: unknown[]) => Promise<{ rowCount?: number }>;
      end: () => Promise<void>;
    },
  ) => Promise<number>;
  closeGatewayServer: (server: unknown) => Promise<void>;
  runChildWithSignalTeardown: (opts: {
    spawnChild: () => ReturnType<typeof spawn>;
    waitForReady: (child: ReturnType<typeof spawn>) => Promise<void>;
    signal?: NodeJS.Signals;
    killTimeoutMs?: number;
    cleanupExternal?: () => Promise<void>;
  }) => Promise<number | null>;
  verifyExternalResourceCleanup: (
    resources: {
      containerId?: string | null;
      gatewayPort?: number | null;
      localMountpoint?: string | null;
      canonicalLocalMountpoint?: string | null;
      ngrokPid?: number | null;
      vercelSandboxIds?: string[];
      vercelSnapshotId?: string | null;
      modalSandboxIds?: string[];
    },
    probes?: {
      isContainerPresent?: (id: string) => Promise<boolean>;
      assertTcpPortClosed?: (port: number) => Promise<void>;
      readMountTable?: () => Promise<string>;
      pathExists?: (path: string) => boolean;
      isPidAlive?: (pid: number) => boolean;
      getVercelSandboxStatus?: (id: string) => Promise<string>;
      getVercelSnapshotStatus?: (id: string) => Promise<string>;
      pollModalSandbox?: (id: string) => Promise<number | null>;
    },
  ) => Promise<void>;
}

let cachedModulePromise: Promise<BenchCloudModule> | null = null;

async function loadBenchModule(): Promise<BenchCloudModule> {
  if (!cachedModulePromise) {
    cachedModulePromise = (async () => {
      const prevArgv = process.argv;
      const origLog = console.log;
      process.argv = [process.execPath, BENCH_SCRIPT_PATH, "--dry-run"];
      console.log = () => {};
      try {
        return (await import(pathToFileURL(BENCH_SCRIPT_PATH).href)) as BenchCloudModule;
      } finally {
        console.log = origLog;
        process.argv = prevArgv;
      }
    })();
  }
  return cachedModulePromise;
}

describe("scripts/bench-cloud-sandboxes.mjs unit contracts", () => {
  it("passes strictly monotonic sequence numbers across warmup and timed writes so flush never hits a warmup-0 SHA-256 collision", async () => {
    const mod = await loadBenchModule();
    expect(typeof mod.benchAsync).toBe("function");
    expect(typeof mod.buildInGuestNodeBench).toBe("function");
    expect(typeof mod.buildInGuestPythonBench).toBe("function");

    const seenSeqs: number[] = [];
    const seenTags: string[] = [];
    await mod.benchAsync(2, 1, async (seq, tag) => {
      seenSeqs.push(seq);
      seenTags.push(tag);
    });
    expect(seenSeqs).toEqual([1, 2, 3]);
    expect(seenTags).toEqual(["warmup-0", "run-0", "run-1"]);

    const scratch = mkdtempSync(join(tmpdir(), "brainfs-seq-unit-"));
    try {
      const stubBin = join(scratch, "stub-brainfs.mjs");
      writeFileSync(
        stubBin,
        `#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const [cmd, targetDir] = process.argv.slice(2);
if (cmd !== "flush") process.exit(1);
const logFile = process.env.STUB_FLUSH_LOG;
const entries = [];
function walk(dir, prefix = "") {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = prefix ? prefix + "/" + name : name;
    if (statSync(full).isDirectory()) walk(full, rel);
    else entries.push(rel + ":" + createHash("sha256").update(readFileSync(full)).digest("hex"));
  }
}
if (existsSync(targetDir)) walk(targetDir);
appendFileSync(logFile, JSON.stringify(entries) + "\\n");
`,
      );
      chmodSync(stubBin, 0o755);

      const seedColdAndWarm = (root: string, seedName: string) => {
        const dir = join(root, seedName);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "cold_4k.txt"), Buffer.alloc(4096, 0x78));
        writeFileSync(join(dir, "cold_256k.bin"), Buffer.alloc(262144, 0x79));
        writeFileSync(join(dir, "warm_4k.txt"), Buffer.alloc(4096, 0x77));
        writeFileSync(join(dir, "warm_256k.bin"), Buffer.alloc(262144, 0x76));
        for (let j = 0; j < 100; j += 1) {
          writeFileSync(join(dir, `warm_batch_${j}.txt`), Buffer.alloc(4096, 0x41 + (j % 26)));
        }
      };

      const nodeTarget = join(scratch, "node-ws");
      const nodeFlushLog = join(scratch, "node-flushes.jsonl");
      const guestNodeScript = join(scratch, "bench-guest.cjs");
      writeFileSync(guestNodeScript, mod.buildInGuestNodeBench(1, 1, 1));
      seedColdAndWarm(nodeTarget, "seed_node");
      execFileSync(process.execPath, [guestNodeScript, nodeTarget, "brainfs", "seed_node"], {
        env: { ...process.env, BRAINFS_GUEST_BIN: stubBin, STUB_FLUSH_LOG: nodeFlushLog },
        encoding: "utf8",
      });
      const nodeSnapshots = readFileSync(nodeFlushLog, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            new Map<string, string>(
              (JSON.parse(line) as string[]).map((e) => e.split(":") as [string, string]),
            ),
        );
      // Snapshots: [0]=initial pre-flush, [1]=4k warmup, [2]=4k timed0, [3]=256k warmup, [4]=256k timed0, [5]=100x4k warmup, [6]=100x4k timed0
      expect(nodeSnapshots).toHaveLength(7);
      expect(nodeSnapshots[1]?.get("single_4k_flush.txt")).not.toBe(
        nodeSnapshots[2]?.get("single_4k_flush.txt"),
      );
      expect(nodeSnapshots[3]?.get("single_256k_flush.bin")).not.toBe(
        nodeSnapshots[4]?.get("single_256k_flush.bin"),
      );
      expect(nodeSnapshots[5]?.get("bench100/d_0.txt")).not.toBe(
        nodeSnapshots[6]?.get("bench100/d_0.txt"),
      );

      const pyTarget = join(scratch, "py-ws");
      const pyFlushLog = join(scratch, "py-flushes.jsonl");
      seedColdAndWarm(pyTarget, "seed_py");
      execFileSync(
        "python3",
        ["-c", mod.buildInGuestPythonBench(1, 1, 1), pyTarget, "brainfs", "seed_py"],
        {
          env: {
            ...process.env,
            PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
            BRAINFS_GUEST_BIN: stubBin,
            STUB_FLUSH_LOG: pyFlushLog,
          },
          encoding: "utf8",
        },
      );
      const pySnapshots = readFileSync(pyFlushLog, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            new Map<string, string>(
              (JSON.parse(line) as string[]).map((e) => e.split(":") as [string, string]),
            ),
        );
      expect(pySnapshots).toHaveLength(7);
      expect(pySnapshots[1]?.get("single_4k_flush.txt")).not.toBe(
        pySnapshots[2]?.get("single_4k_flush.txt"),
      );
      expect(pySnapshots[3]?.get("single_256k_flush.bin")).not.toBe(
        pySnapshots[4]?.get("single_256k_flush.bin"),
      );
      expect(pySnapshots[5]?.get("bench100/d_0.txt")).not.toBe(
        pySnapshots[6]?.get("bench100/d_0.txt"),
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("atomically registers in-flight resources inside cleanup.acquire so mid-create SIGINT/SIGTERM never leaks sandboxes or snapshots", async () => {
    const mod = await loadBenchModule();
    expect(typeof mod.createCleanupTracker).toBe("function");
    const cleanup = mod.createCleanupTracker();
    expect(typeof cleanup.acquire).toBe("function");

    let resolveCreate: ((value: { id: string }) => void) | null = null;
    const releasedIds: string[] = [];

    const acquirePromise = cleanup.acquire(
      "vercel-sandbox-a",
      () =>
        new Promise<{ id: string }>((resolvePromise) => {
          resolveCreate = resolvePromise;
        }),
      async (sb) => {
        releasedIds.push(sb.id);
      },
      "vercelSandboxesStopped",
    );

    const drainPromise = cleanup.drainAll();
    if (resolveCreate) {
      (resolveCreate as (value: { id: string }) => void)({ id: "sbx_mid_signal" });
    }

    await expect(acquirePromise).rejects.toThrow(/interrupted by signal/i);
    await drainPromise;
    expect(releasedIds).toEqual(["sbx_mid_signal"]);
    expect(cleanup.stats.vercelSandboxesStopped).toBe(1);
    expect(cleanup.stats.pending).toBe(0);
    expect(cleanup.stats.failed).toBe(0);

    // Late registration after drainAll completed still triggers immediate teardown
    let lateCleaned = false;
    cleanup.register("late-resource", async () => {
      lateCleaned = true;
    });
    await cleanup.drainAll();
    expect(lateCleaned).toBe(true);
    expect(cleanup.stats.pending).toBe(0);

    // Repeated signals wait for active drain instead of calling process.exit immediately, and main().catch honors isShuttingDown()
    const src = readFileSync(BENCH_SCRIPT_PATH, "utf8");
    expect(src).toContain("activeCleanup?.isShuttingDown()");
    expect(src).not.toMatch(/if\s*\(\s*signalDrainStarted\s*\)\s*\{\s*process\.exit/);
  });

  it("waits past 15s for slow in-flight cloud creations during drainAll without abandoning teardown", async () => {
    const mod = await loadBenchModule();
    expect(typeof mod.createCleanupTracker).toBe("function");

    vi.useFakeTimers();
    try {
      const cleanup = mod.createCleanupTracker();
      expect(typeof cleanup.acquire).toBe("function");

      let released = false;
      const acquirePromise = cleanup.acquire(
        "slow-vercel-snapshot",
        () =>
          new Promise<{ snapshotId: string }>((resolveSnap) => {
            setTimeout(() => resolveSnap({ snapshotId: "snap_20s" }), 20_000);
          }),
        async () => {
          released = true;
        },
        "snapshotsDeleted",
      );
      acquirePromise.catch(() => {});

      let drainFinished = false;
      const drainPromise = cleanup.drainAll().then(() => {
        drainFinished = true;
      });

      await vi.advanceTimersByTimeAsync(16_000);
      expect(drainFinished).toBe(false);
      expect(released).toBe(false);

      await vi.advanceTimersByTimeAsync(5_000);
      await drainPromise;
      expect(drainFinished).toBe(true);
      expect(released).toBe(true);
      expect(cleanup.stats.snapshotsDeleted).toBe(1);
      expect(cleanup.stats.pending).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates the spawned child and runs external container cleanup in finally when waitForReady fails", async () => {
    const mod = await loadBenchModule();
    expect(typeof mod.runChildWithSignalTeardown).toBe("function");

    let spawnedPid = 0;
    let externalCleaned = false;
    await expect(
      mod.runChildWithSignalTeardown({
        spawnChild: () => {
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: "ignore",
          });
          spawnedPid = child.pid ?? 0;
          return child;
        },
        waitForReady: async () => {
          throw new Error("Simulated waitUntil container readiness timeout");
        },
        cleanupExternal: async () => {
          externalCleaned = true;
        },
      }),
    ).rejects.toThrow("Simulated waitUntil container readiness timeout");

    expect(spawnedPid).toBeGreaterThan(0);
    expect(externalCleaned).toBe(true);
    expect(() => process.kill(spawnedPid, 0)).toThrow();

    const integrationSrc = readFileSync(
      resolve(REPO_ROOT, "tests/integration/cloud-sandboxes.test.ts"),
      "utf8",
    );
    expect(integrationSrc).toContain("runChildWithSignalTeardown");
  });

  it("verifies external resource teardown across Docker, TCP port, mount table, PID, Vercel, and Modal and preserves sub-0.01ms latencies", async () => {
    const mod = await loadBenchModule();
    expect(typeof mod.formatLatencyMs).toBe("function");
    expect(typeof mod.closeGatewayServer).toBe("function");
    expect(typeof mod.verifyExternalResourceCleanup).toBe("function");

    expect(mod.formatLatencyMs(0.0042)).toBe(0.0042);
    expect(mod.formatLatencyMs(0.0042)).toBeGreaterThan(0);
    expect(mod.formatLatencyMs(12.345)).toBe(12.35);

    // Real TCP server open -> verifyExternalResourceCleanup rejects -> closeGatewayServer closes it -> passes
    const srv = createServer();
    await new Promise<void>((resolveListen) => srv.listen(0, "127.0.0.1", () => resolveListen()));
    const address = srv.address();
    const port = typeof address === "object" && address ? address.port : 0;
    expect(port).toBeGreaterThan(0);

    await expect(mod.verifyExternalResourceCleanup({ gatewayPort: port })).rejects.toThrow(
      /still accepting connections/i,
    );

    await mod.closeGatewayServer(srv);
    await expect(mod.verifyExternalResourceCleanup({ gatewayPort: port })).resolves.toBeUndefined();

    // Zero-arg GatewayListenHandle close() also closes cleanly
    let handleClosed = false;
    await mod.closeGatewayServer({
      port: 0,
      close() {
        handleClosed = true;
      },
    });
    expect(handleClosed).toBe(true);

    // Rejects leaked container, mountpoint, PID, Vercel sandbox, Vercel snapshot, or Modal sandbox
    await expect(
      mod.verifyExternalResourceCleanup(
        { containerId: "cid_leaked" },
        { isContainerPresent: async () => true },
      ),
    ).rejects.toThrow(/Docker container cid_leaked/i);

    await expect(
      mod.verifyExternalResourceCleanup(
        { localMountpoint: "/tmp/mnt-leak" },
        { readMountTable: async () => "nfs on /tmp/mnt-leak (nfs)", pathExists: () => true },
      ),
    ).rejects.toThrow(/remained mounted/i);

    await expect(
      mod.verifyExternalResourceCleanup({ ngrokPid: process.pid }, { isPidAlive: () => true }),
    ).rejects.toThrow(/ngrok process/i);

    await expect(
      mod.verifyExternalResourceCleanup(
        {
          containerId: "cid_clean",
          localMountpoint: "/tmp/mnt-clean",
          ngrokPid: 999999,
          vercelSandboxIds: ["sbx_1", "sbx_2"],
          vercelSnapshotId: "snap_1",
          modalSandboxIds: ["sb-modal-1", "sb-modal-2"],
        },
        {
          isContainerPresent: async () => false,
          readMountTable: async () => "",
          pathExists: () => false,
          isPidAlive: () => false,
          getVercelSandboxStatus: async () => "stopped",
          getVercelSnapshotStatus: async () => "deleted",
          pollModalSandbox: async () => 0,
        },
      ),
    ).resolves.toBeUndefined();

    const integrationSrc = readFileSync(
      resolve(REPO_ROOT, "tests/integration/cloud-sandboxes.test.ts"),
      "utf8",
    );
    const ac32Slice = integrationSrc.slice(integrationSrc.indexOf("BFS-14 AC3.2:"));
    expect(ac32Slice).toContain("verifyExternalResourceCleanup");
    expect(ac32Slice).not.toContain("toBeGreaterThanOrEqual(0)");
  });

  it("cleans up created kernos-* workspaces on --db-url and uses non-blocking async Postgres readiness polling", async () => {
    const mod = await loadBenchModule();
    expect(typeof mod.deleteBenchmarkWorkspaces).toBe("function");
    expect(typeof mod.startPostgresContainer).toBe("function");
    expect(typeof mod.printHelp).toBe("function");

    let helpText = "";
    mod.printHelp((chunk) => {
      helpText += chunk;
    });
    expect(helpText).toMatch(/--db-url.*Migrate schema.*delete created kernos-\*/i);

    const executedQueries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    let ended = false;
    class FakePgClient {
      async connect() {}
      async query(sql: string, params?: unknown[]) {
        executedQueries.push({ sql, params });
        return { rowCount: Array.isArray(params?.[0]) ? params[0].length : 0 };
      }
      async end() {
        ended = true;
      }
    }
    const deleted = await mod.deleteBenchmarkWorkspaces(
      "postgres://localhost/test",
      ["kernos-a", "kernos-b", "kernos-a"],
      FakePgClient,
    );
    expect(deleted).toBe(2);
    expect(ended).toBe(true);
    expect(executedQueries).toHaveLength(2);
    expect(executedQueries[0]?.sql).toContain("DELETE FROM fs_files");
    expect(executedQueries[1]?.sql).toContain("DELETE FROM fs_workspaces");
    expect(executedQueries[1]?.params).toEqual([["kernos-a", "kernos-b"]]);

    // Non-blocking startPostgresContainer registers container removal immediately and aborts when drainAll fires mid-poll
    const cleanup = mod.createCleanupTracker();
    const dockerCalls: string[][] = [];
    let pollAttempt = 0;
    const startPromise = mod.startPostgresContainer(cleanup, {
      execFile: async (_file, args) => {
        dockerCalls.push(args);
        if (args[0] === "run") return { stdout: "cid_async_pg\n", stderr: "" };
        if (args[0] === "port") return { stdout: "127.0.0.1:55432\n", stderr: "" };
        if (args[0] === "exec" && args.includes("pg_isready")) {
          pollAttempt += 1;
          if (pollAttempt === 1) {
            void cleanup.drainAll();
          }
          throw new Error("pg not ready yet");
        }
        return { stdout: "", stderr: "" };
      },
      sleep: async () => {},
      timeoutMs: 5_000,
    });

    await expect(startPromise).rejects.toThrow();
    await cleanup.drainAll();
    expect(dockerCalls.some((args) => args[0] === "rm" && args.includes("cid_async_pg"))).toBe(
      true,
    );
    expect(cleanup.stats.containersRemoved).toBe(1);

    const benchSrc = readFileSync(BENCH_SCRIPT_PATH, "utf8");
    expect(benchSrc).not.toContain("Atomics.wait");
  });
});
