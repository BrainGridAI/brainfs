#!/usr/bin/env node
/**
 * Live Cloud Sandbox Read/Write & Cross-Sandbox Durability Benchmark.
 *
 * Measures end-to-end p50/p95 read, write, attach, and cross-sandbox
 * handoff latencies across four suites:
 *   1. brainfsHost     Host Node.js N-API SDK against PostgreSQL 17 CAS
 *   2. coLocatedMount  Local brainfs mount against loopback HTTP gateway (< 0.2 ms RTT)
 *   3. vercel          Live Vercel Sandbox (@vercel/sandbox) SDK, ext4, FUSE3, and snapshot()
 *   4. modal           Live Modal Sandbox (modal) SDK, overlayfs, Modal Volume, and mount --auto
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { homedir, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SANDBOX_TIMEOUT_MS = 180_000;
const SNAPSHOT_EXPIRATION_MS = 86_400_000;
const SIGNAL_HANDLERS = ["SIGINT", "SIGTERM"];
const ALL_SUITES = ["brainfsHost", "coLocatedMount", "vercel", "modal"];

const SUITE_WORKLOADS = {
  brainfsHost: [
    "warmOpenTurnMs",
    "read1_4k",
    "read1_256k",
    "read100_4k",
    "write1_4k",
    "write1_256k",
    "write100_4k",
  ],
  coLocatedMount: [
    "mountAttachMs",
    "read1_4k_cold_ms",
    "read1_256k_cold_ms",
    "read1_4k_warm",
    "read1_256k_warm",
    "read100_4k_warm",
    "write1_4k_durable_flush",
    "write1_256k_durable_flush",
    "write100_4k_durable_flush",
  ],
  vercel: [
    "coldCreateMs",
    "brainfsMountAttachMs",
    "gatewayHttpsRttMs",
    "hostSdk_read1_4k",
    "hostSdk_read1_256k",
    "hostSdk_read100_4k_conc16",
    "hostSdk_write1_4k",
    "hostSdk_write1_256k",
    "hostSdk_write100_4k",
    "inVmNativeDisk",
    "inVmBrainfsFuse",
    "hostToMountedSandboxSseMs",
    "nativeSnapshotCreateMs",
    "nativeSnapshotBootAndReadMs",
    "nativeCrossSandboxTotalMs",
  ],
  modal: [
    "coldCreateWithVolumeMs",
    "gatewayHttpsRttMs",
    "brainfsAutoSyncAttachMs",
    "hostSdk_read1_4k",
    "hostSdk_read1_256k",
    "hostSdk_read100_4k_conc16",
    "hostSdk_write1_4k",
    "hostSdk_write1_256k",
    "hostSdk_write100_4k_conc16",
    "inSandboxOverlayFs",
    "inSandboxModalVolume",
    "inSandboxBrainfsAutoSync",
    "volumeCrossSandbox",
  ],
};

const DOCKER_ENV = {
  ...process.env,
  PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

export function printHelp(writeFn = (text) => process.stdout.write(text)) {
  writeFn(
    [
      "Usage: node scripts/bench-cloud-sandboxes.mjs [options]",
      "",
      "Options:",
      "  --dry-run             Print suite metadata JSON and exit without side effects",
      "  --iters <N>           Timed single-file iterations per operation (default: 5)",
      "  --warmup <N>          Untimed warmup iterations per operation (default: 1)",
      "  --batch-iters <N>     Timed 100-file batch iterations per operation (default: 3)",
      "  --modal-poll-ms <MS>  Modal Volume cross-sandbox poll window in ms (default: 6000);",
      "                        the reloadVolumes() phase polls for twice this window",
      "  --only <s1,s2>        Comma-separated subset of brainfsHost,coLocatedMount,vercel,modal",
      "  --skip-snapshot       Skip Vercel sandbox.snapshot() + restore handoff measurement",
      "  --db-url <URL>        Migrate schema on an existing PostgreSQL URL and delete created kernos-* benchmark workspaces on exit",
      "  --json-out <PATH>     Write final JSON report to PATH",
      "  -h, --help            Show this help text",
      "",
    ].join("\n"),
  );
}

function readFlagValue(argv, idx, flag) {
  const val = argv[idx + 1];
  if (val === undefined || val.startsWith("-")) {
    throw new Error(`Flag ${flag} requires a value`);
  }
  return val;
}

function parseIntFlag(raw, flag, min) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Flag ${flag} requires an integer >= ${min}, got '${raw}'`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`Flag ${flag} requires an integer >= ${min}, got '${raw}'`);
  }
  return parsed;
}

export function parseArgs(argv) {
  const opts = {
    help: false,
    dryRun: false,
    iters: 5,
    warmup: 1,
    batchIters: 3,
    modalPollMs: 6_000,
    skipSnapshot: false,
    only: [...ALL_SUITES],
    dbUrl: process.env.BRAINFS_BENCH_DATABASE_URL ?? "",
    jsonOut: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--skip-snapshot") {
      opts.skipSnapshot = true;
    } else if (arg === "--iters") {
      opts.iters = parseIntFlag(readFlagValue(argv, i, arg), arg, 1);
      i += 1;
    } else if (arg === "--warmup") {
      opts.warmup = parseIntFlag(readFlagValue(argv, i, arg), arg, 0);
      i += 1;
    } else if (arg === "--batch-iters") {
      opts.batchIters = parseIntFlag(readFlagValue(argv, i, arg), arg, 1);
      i += 1;
    } else if (arg === "--modal-poll-ms") {
      opts.modalPollMs = parseIntFlag(readFlagValue(argv, i, arg), arg, 100);
      i += 1;
    } else if (arg === "--only") {
      const requested = readFlagValue(argv, i, arg)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (requested.length === 0) {
        throw new Error(`--only must name at least one of: ${ALL_SUITES.join(", ")}`);
      }
      for (const name of requested) {
        if (!ALL_SUITES.includes(name)) {
          throw new Error(`Unknown suite '${name}' in --only (valid: ${ALL_SUITES.join(", ")})`);
        }
      }
      opts.only = requested;
      i += 1;
    } else if (arg === "--db-url") {
      opts.dbUrl = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--json-out") {
      opts.jsonOut = resolve(process.cwd(), readFlagValue(argv, i, arg));
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete flag: ${arg}`);
    }
  }
  return opts;
}

function resolveCommonRepoRoot() {
  try {
    const commonGitDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return resolve(REPO_ROOT, commonGitDir, "..");
  } catch {
    return REPO_ROOT;
  }
}

function resolveBinary(envVar, relPaths, hint) {
  const commonRoot = resolveCommonRepoRoot();
  const candidates = [
    process.env[envVar],
    ...relPaths.flatMap((rel) => [join(REPO_ROOT, rel), join(commonRoot, rel)]),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Missing binary (checked ${candidates.join(", ")}); ${hint}`);
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function ensureReleaseNativeAddon(deps = {}) {
  const env = deps.env ?? process.env;
  if (env.BRAINFS_BENCH_ALLOW_DEBUG_NAPI === "1") {
    return { skipped: true, builtPath: null, addonDest: null };
  }
  const repoRoot = deps.repoRoot ?? REPO_ROOT;
  const os = deps.platform ?? platform();
  const libName =
    os === "darwin"
      ? "libbrainfs_napi.dylib"
      : os === "win32"
        ? "brainfs_napi.dll"
        : "libbrainfs_napi.so";
  const runCargoBuild =
    deps.runCargoBuild ??
    ((cwd, buildEnv) => {
      execFileSync("cargo", ["build", "--release", "--package", "brainfs-napi", "--locked"], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildEnv,
      });
    });

  const buildEnv = {
    ...env,
    PATH: `${env.HOME ?? ""}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${env.PATH ?? ""}`,
  };
  runCargoBuild(repoRoot, buildEnv);

  const targetDir = env.CARGO_TARGET_DIR
    ? resolve(repoRoot, env.CARGO_TARGET_DIR)
    : join(repoRoot, "target");
  const builtPath = join(targetDir, "release", libName);
  if (!existsSync(builtPath)) {
    throw new Error(`Expected release native addon at ${builtPath} after cargo build --release`);
  }
  const addonDest = join(repoRoot, "packages/brainfs/brainfs.node");
  if (
    existsSync(addonDest) &&
    statSync(addonDest).size === statSync(builtPath).size &&
    sha256File(addonDest) === sha256File(builtPath)
  ) {
    return { skipped: false, staged: false, builtPath, addonDest };
  }
  const tmpDest = `${addonDest}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  copyFileSync(builtPath, tmpDest);
  renameSync(tmpDest, addonDest);
  return { skipped: false, staged: true, builtPath, addonDest };
}

function mountRuntimeDirFor(canonicalMountpoint) {
  const hash16 = createHash("sha256").update(canonicalMountpoint).digest("hex").slice(0, 16);
  return join(tmpdir(), `brainfs-mnt-${hash16}`);
}

export function createCleanupTracker() {
  const active = new Map();
  const inFlight = new Set();
  const triedInDrain = new Set();
  const lateRuns = new Set();
  let nextId = 1;
  let signalShutdown = false;
  let draining = false;
  let drained = false;
  let drainPromise = null;
  const stats = {
    pending: 0,
    failed: 0,
    errors: [],
    snapshotsDeleted: 0,
    vercelSandboxesStopped: 0,
    modalSandboxesTerminated: 0,
    modalVolumesClosed: 0,
    modalClientsClosed: 0,
    containersRemoved: 0,
    tunnelsStopped: 0,
    gatewaysClosed: 0,
    localMountsUnmounted: 0,
    workspacesDeleted: 0,
  };

  function markSignalShutdown() {
    signalShutdown = true;
  }

  function isSignalShuttingDown() {
    return signalShutdown;
  }

  function isShuttingDown() {
    return signalShutdown || draining;
  }

  function assertAlive() {
    if (signalShutdown) throw new Error("Benchmark interrupted by signal");
    if (draining) throw new Error("Cleanup tracker is already draining");
  }

  function syncFailureStats() {
    stats.pending = active.size;
    const failedEntries = [...active.values()].filter((e) => e.lastError !== null);
    stats.failed = failedEntries.length;
    stats.errors = failedEntries.map((e) => `${e.label}: ${e.lastError}`);
  }

  function runEntry(id) {
    const entry = active.get(id);
    if (!entry) return Promise.resolve();
    if (!entry.promise) {
      const runPromise = (async () => {
        await Promise.resolve();
        try {
          await entry.fn();
          active.delete(id);
          syncFailureStats();
          if (entry.counterKey) stats[entry.counterKey] += 1;
        } catch (err) {
          if (entry.promise === runPromise) {
            entry.promise = null;
          }
          entry.lastError = err instanceof Error ? err.message : String(err);
          syncFailureStats();
        }
      })();
      entry.promise = runPromise;
    }
    return entry.promise;
  }

  function register(label, fn, counterKey = null) {
    const id = nextId++;
    active.set(id, { label, fn, counterKey, promise: null, lastError: null });
    syncFailureStats();
    if (drained) {
      const p = runEntry(id).finally(() => lateRuns.delete(p));
      lateRuns.add(p);
    }
    return () => runEntry(id);
  }

  async function trackInFlight(factory) {
    assertAlive();
    const p = Promise.resolve().then(factory);
    inFlight.add(p);
    try {
      const value = await p;
      assertAlive();
      return value;
    } finally {
      inFlight.delete(p);
    }
  }

  async function acquire(label, createFn, releaseFn, counterKey = null) {
    assertAlive();
    let release = async () => {};
    const p = (async () => {
      const resource = await createFn();
      release = register(label, () => releaseFn(resource), counterKey);
      return resource;
    })();
    inFlight.add(p);
    try {
      const resource = await p;
      assertAlive();
      return { resource, release };
    } finally {
      inFlight.delete(p);
    }
  }

  async function drainAll() {
    if (drainPromise) {
      await drainPromise;
      if (lateRuns.size > 0) {
        await Promise.allSettled([...lateRuns]);
      }
      return;
    }
    draining = true;
    drainPromise = (async () => {
      while (true) {
        if (inFlight.size > 0) {
          await Promise.allSettled([...inFlight]);
          continue;
        }
        const nextBatch = [...active.keys()].reverse().filter((id) => !triedInDrain.has(id));
        if (nextBatch.length === 0) {
          if (inFlight.size > 0) continue;
          break;
        }
        for (const id of nextBatch) {
          triedInDrain.add(id);
          await runEntry(id);
        }
      }
      drained = true;
      if (lateRuns.size > 0) {
        await Promise.allSettled([...lateRuns]);
      }
    })();
    return drainPromise;
  }

  return {
    register,
    acquire,
    drainAll,
    trackInFlight,
    assertAlive,
    markSignalShutdown,
    isSignalShuttingDown,
    isShuttingDown,
    stats,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function formatLatencyMs(ms) {
  if (ms > 0 && ms < 0.01) {
    return Math.max(0.0001, Number(ms.toFixed(4)));
  }
  return Number(ms.toFixed(2));
}

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function benchAsync(iters, warmup, fn) {
  let seq = 0;
  for (let i = 0; i < warmup; i += 1) {
    seq += 1;
    await fn(seq, `warmup-${i}`);
  }
  const samples = [];
  for (let i = 0; i < iters; i += 1) {
    seq += 1;
    const t0 = performance.now();
    await fn(seq, `run-${i}`);
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return {
    p50: formatLatencyMs(pct(samples, 50)),
    p95: formatLatencyMs(pct(samples, 95)),
    samples: samples.map((x) => formatLatencyMs(x)),
  };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export async function resolveVercelCredentials() {
  if (
    process.env.VERCEL_OIDC_TOKEN &&
    !process.env.VERCEL_TOKEN &&
    !process.env.VERCEL_TEAM_ID &&
    !process.env.VERCEL_PROJECT_ID
  ) {
    return {};
  }

  const cliDirs = [
    join(homedir(), "Library/Application Support/com.vercel.cli"),
    join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "com.vercel.cli"),
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "com.vercel.cli"),
  ];
  let token = process.env.VERCEL_TOKEN || process.env.VERCEL_OIDC_TOKEN || "";
  let teamId = process.env.VERCEL_TEAM_ID || "";
  let projectId = process.env.VERCEL_PROJECT_ID || "";

  const linkedPath = join(REPO_ROOT, ".vercel/project.json");
  if (existsSync(linkedPath)) {
    const linked = JSON.parse(readFileSync(linkedPath, "utf8"));
    teamId ||= linked.orgId || "";
    projectId ||= linked.projectId || "";
  }
  for (const dir of cliDirs) {
    if (!token && existsSync(join(dir, "auth.json"))) {
      token = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")).token || "";
    }
    if (!teamId && existsSync(join(dir, "config.json"))) {
      teamId = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).currentTeam || "";
    }
  }
  if (!token) {
    throw new Error(
      "Missing Vercel token; set VERCEL_TOKEN (or VERCEL_OIDC_TOKEN) or run 'vercel login'",
    );
  }
  if (teamId && !projectId) {
    const res = await fetch(
      `https://api.vercel.com/v9/projects/vercel-sandbox-default-project?teamId=${encodeURIComponent(teamId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (res.ok) {
      const body = await res.json();
      projectId = body.id || "";
    }
  }
  if (!teamId || !projectId) {
    throw new Error(
      "Missing Vercel project scope; set VERCEL_TEAM_ID and VERCEL_PROJECT_ID (or VERCEL_OIDC_TOKEN) or run 'vercel link'",
    );
  }
  return { token, teamId, projectId };
}

export function resolveModalClient(ModalClient) {
  if (process.env.MODAL_TOKEN_ID && process.env.MODAL_TOKEN_SECRET) {
    return new ModalClient({
      tokenId: process.env.MODAL_TOKEN_ID,
      tokenSecret: process.env.MODAL_TOKEN_SECRET,
    });
  }
  const modalTomlPath = join(homedir(), ".modal.toml");
  if (existsSync(modalTomlPath)) {
    const raw = readFileSync(modalTomlPath, "utf8");
    const blocks = raw.split(/\n(?=\[)/g);
    const wantedProfile = process.env.MODAL_PROFILE ? `[${process.env.MODAL_PROFILE}]` : "";
    if (wantedProfile) {
      const explicitBlock = blocks.find((b) => b.trimStart().startsWith(wantedProfile));
      if (!explicitBlock) {
        throw new Error(`MODAL_PROFILE '${process.env.MODAL_PROFILE}' not found in ~/.modal.toml`);
      }
      const idMatch = explicitBlock.match(/token_id\s*=\s*"([^"]+)"/);
      const secretMatch = explicitBlock.match(/token_secret\s*=\s*"([^"]+)"/);
      if (!idMatch?.[1] || !secretMatch?.[1]) {
        throw new Error(
          `MODAL_PROFILE '${process.env.MODAL_PROFILE}' is missing token_id/token_secret`,
        );
      }
      return new ModalClient({ tokenId: idMatch[1], tokenSecret: secretMatch[1] });
    }
    const chosen = blocks.find((b) => /\bactive\s*=\s*true\b/.test(b)) || blocks[0] || "";
    const idMatch = chosen.match(/token_id\s*=\s*"([^"]+)"/);
    const secretMatch = chosen.match(/token_secret\s*=\s*"([^"]+)"/);
    if (idMatch?.[1] && secretMatch?.[1]) {
      return new ModalClient({ tokenId: idMatch[1], tokenSecret: secretMatch[1] });
    }
  }
  return new ModalClient();
}

export async function closeGatewayServer(gatewayServer) {
  if (!gatewayServer) return;
  if (typeof gatewayServer.closeAllConnections === "function") {
    gatewayServer.closeAllConnections();
  }
  if (typeof gatewayServer.close === "function") {
    if (gatewayServer.close.length >= 1) {
      await new Promise((resolveClose, rejectClose) => {
        gatewayServer.close((err) => {
          if (err && err.code !== "ERR_SERVER_NOT_RUNNING") {
            rejectClose(err);
          } else {
            resolveClose();
          }
        });
      });
    } else {
      await gatewayServer.close();
    }
  }
  if (typeof gatewayServer.port === "number" && gatewayServer.port > 0) {
    const deadline = Date.now() + 5_000;
    while (true) {
      try {
        await defaultProbeTcpClosed(gatewayServer.port);
        break;
      } catch (err) {
        if (Date.now() >= deadline) throw err;
        await sleep(25);
      }
    }
  }
}

async function startNgrokHttpsTunnel(localPort) {
  const ngrokBin = existsSync("/opt/homebrew/bin/ngrok")
    ? "/opt/homebrew/bin/ngrok"
    : existsSync("/usr/local/bin/ngrok")
      ? "/usr/local/bin/ngrok"
      : "ngrok";
  let spawnErr = null;
  const proc = spawn(ngrokBin, ["http", String(localPort), "--log=stdout", "--log-format=json"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}` },
  });
  proc.once("error", (err) => {
    spawnErr = err;
  });

  let publicUrl = null;
  let logs = "";
  proc.stdout.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    logs += text;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (typeof entry.url === "string" && entry.url.startsWith("https://")) {
          publicUrl = entry.url;
        }
      } catch {
        // ignore non-json log line
      }
    }
  });
  proc.stderr.on("data", (c) => {
    logs += c.toString("utf8");
  });

  const stopProc = async () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise((resolveExit) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        resolveExit();
      }, 2_000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolveExit();
      }
    });
  };

  const deadline = Date.now() + 12_000;
  while (!publicUrl && Date.now() < deadline) {
    if (spawnErr) throw spawnErr;
    if (proc.exitCode !== null) break;
    await sleep(100);
  }
  if (!publicUrl) {
    await stopProc();
    throw new Error(`ngrok failed to establish HTTPS tunnel:\n${logs}`);
  }
  return { url: publicUrl, pid: proc.pid ?? null, stop: stopProc };
}

export async function startPostgresContainer(cleanup, deps = {}) {
  const runCmd =
    deps.execFile ??
    ((file, args, opts) => execFileAsync(file, args, { ...opts, env: DOCKER_ENV }));
  const sleepImpl = deps.sleep ?? sleep;
  const timeoutMs = deps.timeoutMs ?? 25_000;
  const pollIntervalMs = deps.pollIntervalMs ?? 150;
  const name = `brainfs-cloud-bench-${randomUUID().slice(0, 8)}`;

  const { resource: cid, release: releasePg } = await cleanup.acquire(
    "docker-postgres",
    async () => {
      const { stdout } = await runCmd(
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
          "POSTGRES_DB=brainfs_bench",
          "-p",
          "127.0.0.1::5432",
          "pgvector/pgvector:pg17",
        ],
        { encoding: "utf8" },
      );
      return stdout.trim();
    },
    async (containerId) => {
      await runCmd("docker", ["rm", "-f", "-v", containerId], { encoding: "utf8" });
    },
    "containersRemoved",
  );

  try {
    const { stdout: portStdout } = await runCmd("docker", ["port", cid, "5432/tcp"], {
      encoding: "utf8",
    });
    const hostPort = portStdout.trim().split(":").pop().trim();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      cleanup.assertAlive();
      try {
        await runCmd(
          "docker",
          [
            "exec",
            cid,
            "pg_isready",
            "-h",
            "127.0.0.1",
            "-p",
            "5432",
            "-U",
            "postgres",
            "-d",
            "brainfs_bench",
          ],
          { encoding: "utf8" },
        );
        await runCmd(
          "docker",
          [
            "exec",
            cid,
            "psql",
            "-h",
            "127.0.0.1",
            "-p",
            "5432",
            "-U",
            "postgres",
            "-d",
            "brainfs_bench",
            "-c",
            "SELECT 1",
          ],
          { encoding: "utf8" },
        );
        return {
          cid,
          name,
          releasePg,
          url: `postgres://postgres:postgres@127.0.0.1:${hostPort}/brainfs_bench`,
        };
      } catch (err) {
        if (cleanup.isShuttingDown()) throw err;
        await sleepImpl(pollIntervalMs);
      }
    }
    throw new Error("Timed out waiting for pgvector/pgvector:pg17 container");
  } catch (err) {
    await releasePg();
    throw err;
  }
}

export async function deleteBenchmarkWorkspaces(databaseUrl, workspaceIds, ClientCtor = null) {
  const ids = [...new Set(workspaceIds)].filter(Boolean);
  if (ids.length === 0) return 0;
  let ResolvedClient = ClientCtor;
  if (!ResolvedClient) {
    const pgMod = await import("pg");
    ResolvedClient = pgMod.Client ?? pgMod.default?.Client;
  }
  const client = new ResolvedClient({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("DELETE FROM fs_files WHERE workspace_id = ANY($1::text[])", [ids]);
    const res = await client.query(
      "DELETE FROM fs_workspaces WHERE workspace_id = ANY($1::text[])",
      [ids],
    );
    return res?.rowCount ?? ids.length;
  } finally {
    await client.end();
  }
}

export async function runChildWithSignalTeardown({
  spawnChild,
  waitForReady,
  signal = "SIGTERM",
  killTimeoutMs = 5_000,
  cleanupExternal = async () => {},
}) {
  const child = spawnChild();
  const waitForChildExit = () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise((resolveExit) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, killTimeoutMs);
      child.once("exit", (code, sig) => {
        clearTimeout(timer);
        resolveExit({ code, signal: sig });
      });
    });
  };

  try {
    await waitForReady(child);
    const exitPromise = waitForChildExit();
    try {
      child.kill(signal);
    } catch {}
    const { code } = await exitPromise;
    return code;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exitPromise = waitForChildExit();
      try {
        child.kill("SIGTERM");
      } catch {}
      await exitPromise;
    }
    await cleanupExternal();
  }
}

async function defaultProbeTcpClosed(port) {
  await new Promise((resolveClosed, rejectOpen) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolveClosed();
    }, 1_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      rejectOpen(new Error(`Gateway TCP port ${port} is still accepting connections`));
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolveClosed();
    });
  });
}

export function isVercelNotFoundError(err) {
  if (!err || typeof err !== "object") return false;
  const status =
    err.response?.status ?? err.response?.statusCode ?? err.status ?? err.statusCode ?? null;
  return status === 404;
}

export function isModalNotFoundError(err) {
  if (!err || typeof err !== "object") return false;
  if (typeof err.code === "number") {
    return err.code === 5;
  }
  return err.constructor?.name === "NotFoundError";
}

function isPermanentAuthError(err) {
  if (!err || typeof err !== "object") return false;
  const httpStatus =
    err.response?.status ?? err.response?.statusCode ?? err.status ?? err.statusCode ?? null;
  if (httpStatus === 401 || httpStatus === 403) return true;
  if (typeof err.code === "number" && (err.code === 7 || err.code === 16)) return true;
  return false;
}

export async function deleteModalVolumeById(modalClient, volumeId, opts = {}) {
  if (!volumeId) return;
  const maxAttempts = opts.maxAttempts ?? 3;
  const retryDelayMs = opts.retryDelayMs ?? 250;
  const sleepImpl = opts.sleep ?? sleep;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await modalClient.cpClient.volumeDelete({ volumeId });
      return;
    } catch (err) {
      if (isModalNotFoundError(err)) return;
      lastErr = err;
      if (isPermanentAuthError(err) || attempt === maxAttempts) {
        throw err;
      }
      await sleepImpl(retryDelayMs);
    }
  }
  if (lastErr) throw lastErr;
}

export function createLiveProviderCleanupProbes({
  VercelSandbox,
  VercelSnapshot,
  vercelCreds,
  modalClient,
}) {
  return {
    getVercelSandboxStatus: async (sandboxId) => {
      try {
        const sb = await VercelSandbox.get({ ...vercelCreds, sandboxId });
        return sb.status;
      } catch (err) {
        if (isVercelNotFoundError(err)) return "not_found";
        throw err;
      }
    },
    getVercelSnapshotStatus: async (snapshotId) => {
      try {
        const snap = await VercelSnapshot.get({ ...vercelCreds, snapshotId });
        return snap.status;
      } catch (err) {
        if (isVercelNotFoundError(err)) return "not_found";
        throw err;
      }
    },
    pollModalSandbox: async (sandboxId) => {
      try {
        const sb = await modalClient.sandboxes.fromId(sandboxId);
        return await sb.poll();
      } catch (err) {
        if (isModalNotFoundError(err)) return -1;
        throw err;
      }
    },
    getModalVolumeState: async (volumeId) => {
      try {
        await modalClient.cpClient.volumeGetById({ volumeId });
        return "present";
      } catch (err) {
        if (isModalNotFoundError(err)) return "not_found";
        throw err;
      }
    },
  };
}

export async function verifyExternalResourceCleanup(resources, probes = {}) {
  const pollTimeoutMs = probes.pollTimeoutMs ?? 15_000;
  const pollIntervalMs = probes.pollIntervalMs ?? 400;
  const sleepImpl = probes.sleep ?? sleep;
  const checkContainerAlive =
    probes.isContainerPresent ??
    (async (containerId) => {
      const { stdout } = await execFileAsync(
        "docker",
        ["ps", "-a", "--no-trunc", "--filter", `id=${containerId}`, "--format", "{{.ID}}"],
        { encoding: "utf8", env: DOCKER_ENV },
      );
      return stdout.trim().length > 0;
    });
  const checkTcpClosed = probes.assertTcpPortClosed ?? defaultProbeTcpClosed;
  const readMountTable =
    probes.readMountTable ??
    (async () => {
      const { stdout } = await execFileAsync("mount", [], { encoding: "utf8" });
      return stdout;
    });
  const checkPathExists = probes.pathExists ?? ((p) => existsSync(p));
  const checkPidAlive =
    probes.isPidAlive ??
    ((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err?.code === "EPERM";
      }
    });
  const getVercelSandboxStatus = probes.getVercelSandboxStatus ?? null;
  const getVercelSnapshotStatus = probes.getVercelSnapshotStatus ?? null;
  const pollModalSandbox = probes.pollModalSandbox ?? null;
  const getModalVolumeState = probes.getModalVolumeState ?? null;

  async function pollUntilTerminal(stepFn, isDone, buildIncompleteError) {
    const deadline = Date.now() + pollTimeoutMs;
    let lastValue;
    let hasValue = false;
    while (true) {
      try {
        lastValue = await stepFn();
        hasValue = true;
        if (isDone(lastValue)) {
          return lastValue;
        }
      } catch (err) {
        if (isPermanentAuthError(err) || Date.now() + pollIntervalMs >= deadline) {
          throw err;
        }
      }
      if (Date.now() + pollIntervalMs >= deadline) {
        break;
      }
      await sleepImpl(pollIntervalMs);
    }
    throw buildIncompleteError(hasValue ? lastValue : "unknown");
  }

  if (resources.containerId) {
    if (await checkContainerAlive(resources.containerId)) {
      throw new Error(`Docker container ${resources.containerId} still exists after cleanup`);
    }
  }
  if (resources.gatewayPort) {
    await checkTcpClosed(resources.gatewayPort);
  }
  if (resources.localMountpoint) {
    const mountTable = await readMountTable();
    if (
      mountTable.includes(` on ${resources.localMountpoint} `) ||
      (resources.canonicalLocalMountpoint &&
        mountTable.includes(` on ${resources.canonicalLocalMountpoint} `))
    ) {
      throw new Error(`Local mountpoint ${resources.localMountpoint} remained mounted`);
    }
    if (checkPathExists(resources.localMountpoint)) {
      throw new Error(`Local mountpoint directory ${resources.localMountpoint} was not removed`);
    }
  }
  if (resources.ngrokPid) {
    if (checkPidAlive(resources.ngrokPid)) {
      throw new Error(`ngrok process ${resources.ngrokPid} is still alive`);
    }
  }
  if (Array.isArray(resources.vercelSandboxIds) && resources.vercelSandboxIds.length > 0) {
    if (!getVercelSandboxStatus) {
      throw new Error("Missing getVercelSandboxStatus probe for Vercel sandbox verification");
    }
    for (const sandboxId of resources.vercelSandboxIds) {
      await pollUntilTerminal(
        () => getVercelSandboxStatus(sandboxId),
        (status) =>
          status === "stopped" ||
          status === "aborted" ||
          status === "failed" ||
          status === "not_found",
        (status) => new Error(`Vercel sandbox ${sandboxId} remained in active status '${status}'`),
      );
    }
  }
  if (resources.vercelSnapshotId) {
    if (!getVercelSnapshotStatus) {
      throw new Error("Missing getVercelSnapshotStatus probe for Vercel snapshot verification");
    }
    await pollUntilTerminal(
      () => getVercelSnapshotStatus(resources.vercelSnapshotId),
      (snapStatus) => snapStatus === "deleted" || snapStatus === "not_found",
      (snapStatus) =>
        new Error(
          `Vercel snapshot ${resources.vercelSnapshotId} remained in status '${snapStatus}'`,
        ),
    );
  }
  if (Array.isArray(resources.modalSandboxIds) && resources.modalSandboxIds.length > 0) {
    if (!pollModalSandbox) {
      throw new Error("Missing pollModalSandbox probe for Modal sandbox verification");
    }
    for (const sandboxId of resources.modalSandboxIds) {
      await pollUntilTerminal(
        () => pollModalSandbox(sandboxId),
        (exitCode) => exitCode !== null,
        () => new Error(`Modal sandbox ${sandboxId} is still running (poll() === null)`),
      );
    }
  }
  if (resources.modalVolumeId) {
    if (!getModalVolumeState) {
      throw new Error("Missing getModalVolumeState probe for Modal volume verification");
    }
    await pollUntilTerminal(
      () => getModalVolumeState(resources.modalVolumeId),
      (volState) => volState === "not_found",
      (volState) =>
        new Error(
          `Modal ephemeral volume ${resources.modalVolumeId} still exists after cleanup (${volState})`,
        ),
    );
  }
}

export function buildInGuestNodeBench(iters, warmup, batchIters) {
  return `
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const targetDir = process.argv[2];
const mode = process.argv[3];
const coldDir = process.argv[4] || '';
const brainfsBin = process.env.BRAINFS_GUEST_BIN || '/usr/local/bin/brainfs';
const ITERS = ${iters};
const WARMUP = ${warmup};
const BATCH_ITERS = ${batchIters};

function fmt(v) {
  return v > 0 && v < 0.01 ? Math.max(0.0001, Number(v.toFixed(4))) : Number(v.toFixed(2));
}

function pct(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  return fmt(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]);
}

function runTimed(n, w, fn) {
  let seq = 0;
  for (let i = 0; i < w; i++) {
    seq += 1;
    fn(seq);
  }
  const samples = [];
  for (let i = 0; i < n; i++) {
    seq += 1;
    const t0 = performance.now();
    fn(seq);
    samples.push(performance.now() - t0);
  }
  return { p50: pct(samples, 50), p95: pct(samples, 95) };
}

fs.mkdirSync(path.join(targetDir, 'bench100'), { recursive: true });
const buf4k = Buffer.alloc(4096, 0x61);
const buf256k = Buffer.alloc(262144, 0x62);
const out = {};

if (mode === 'brainfs' && coldDir) {
  const t0 = performance.now();
  const b1 = fs.readFileSync(path.join(targetDir, coldDir, 'cold_4k.txt'));
  out.read1_4k_cold_ms = fmt(performance.now() - t0);
  if (b1.length !== 4096) throw new Error('bad cold 4k len ' + b1.length);

  const t1 = performance.now();
  const b2 = fs.readFileSync(path.join(targetDir, coldDir, 'cold_256k.bin'));
  out.read1_256k_cold_ms = fmt(performance.now() - t1);
  if (b2.length !== 262144) throw new Error('bad cold 256k len ' + b2.length);
}

const warmDir = (mode === 'brainfs' && coldDir) ? path.join(targetDir, coldDir) : targetDir;

out.write1_4k_local = runTimed(ITERS, WARMUP, (seq) => {
  const p = path.join(targetDir, 'single_4k.txt');
  const fd = fs.openSync(p, 'w');
  buf4k.writeUInt32LE(seq, 0);
  fs.writeSync(fd, buf4k);
  if (mode === 'local') fs.fsyncSync(fd);
  fs.closeSync(fd);
});

out.write1_256k_local = runTimed(ITERS, WARMUP, (seq) => {
  const p = path.join(targetDir, 'single_256k.bin');
  const fd = fs.openSync(p, 'w');
  buf256k.writeUInt32LE(seq, 0);
  fs.writeSync(fd, buf256k);
  if (mode === 'local') fs.fsyncSync(fd);
  fs.closeSync(fd);
});

out.write100_4k_local = runTimed(BATCH_ITERS, WARMUP, (seq) => {
  for (let j = 0; j < 100; j++) {
    const p = path.join(targetDir, 'bench100', 'f_' + j + '.txt');
    const fd = fs.openSync(p, 'w');
    buf4k.writeUInt32LE(seq * 1000 + j, 0);
    fs.writeSync(fd, buf4k);
    if (mode === 'local') fs.fsyncSync(fd);
    fs.closeSync(fd);
  }
});

if (mode === 'brainfs') {
  execFileSync(brainfsBin, ['flush', targetDir], { stdio: 'ignore' });
  out.write1_4k_durable_flush = runTimed(ITERS, WARMUP, (seq) => {
    const p = path.join(targetDir, 'single_4k_flush.txt');
    buf4k.writeUInt32LE(seq, 4);
    fs.writeFileSync(p, buf4k);
    execFileSync(brainfsBin, ['flush', targetDir], { stdio: 'ignore' });
  });
  out.write1_256k_durable_flush = runTimed(ITERS, WARMUP, (seq) => {
    const p = path.join(targetDir, 'single_256k_flush.bin');
    buf256k.writeUInt32LE(seq, 4);
    fs.writeFileSync(p, buf256k);
    execFileSync(brainfsBin, ['flush', targetDir], { stdio: 'ignore' });
  });
  out.write100_4k_durable_flush = runTimed(BATCH_ITERS, WARMUP, (seq) => {
    for (let j = 0; j < 100; j++) {
      const p = path.join(targetDir, 'bench100', 'd_' + j + '.txt');
      buf4k.writeUInt32LE(seq * 1000 + j, 8);
      fs.writeFileSync(p, buf4k);
    }
    execFileSync(brainfsBin, ['flush', targetDir], { stdio: 'ignore' });
  });
}

const warm4kPath = mode === 'brainfs' ? path.join(warmDir, 'warm_4k.txt') : path.join(targetDir, 'single_4k.txt');
const warm256kPath = mode === 'brainfs' ? path.join(warmDir, 'warm_256k.bin') : path.join(targetDir, 'single_256k.bin');
const warmBatchPrefix = mode === 'brainfs' ? path.join(warmDir, 'warm_batch_') : path.join(targetDir, 'bench100', 'f_');
if (mode === 'brainfs') {
  fs.readFileSync(warm4kPath);
  fs.readFileSync(warm256kPath);
  for (let j = 0; j < 100; j++) fs.readFileSync(warmBatchPrefix + j + '.txt');
}
out.read1_4k_warm = runTimed(ITERS, WARMUP, () => {
  if (fs.readFileSync(warm4kPath).length !== 4096) throw new Error('short read');
});
out.read1_256k_warm = runTimed(ITERS, WARMUP, () => {
  if (fs.readFileSync(warm256kPath).length !== 262144) throw new Error('short read 256k');
});
out.read100_4k_warm = runTimed(ITERS, WARMUP, () => {
  for (let j = 0; j < 100; j++) {
    if (fs.readFileSync(warmBatchPrefix + j + '.txt').length !== 4096) throw new Error('short 100 read');
  }
});

console.log(JSON.stringify(out));
`;
}

export function buildInGuestPythonBench(iters, warmup, batchIters) {
  return `
import json, os, struct, subprocess, sys, time

target_dir = sys.argv[1]
mode = sys.argv[2]
seed_dir = sys.argv[3] if len(sys.argv) > 3 else ''
brainfs_bin = os.environ.get('BRAINFS_GUEST_BIN', '/usr/local/bin/brainfs')
ITERS = ${iters}
WARMUP = ${warmup}
BATCH_ITERS = ${batchIters}

def fmt(v):
    return max(0.0001, round(v, 4)) if 0 < v < 0.01 else round(v, 2)

def pct(arr, p):
    s = sorted(arr)
    idx = min(len(s) - 1, max(0, int((p / 100.0) * len(s) + 0.999999) - 1))
    return fmt(s[idx])

def run_timed(n, w, fn):
    seq = 0
    for _ in range(w):
        seq += 1
        fn(seq)
    samples = []
    for _ in range(n):
        seq += 1
        t0 = time.perf_counter_ns()
        fn(seq)
        samples.append((time.perf_counter_ns() - t0) / 1e6)
    return {'p50': pct(samples, 50), 'p95': pct(samples, 95)}

os.makedirs(os.path.join(target_dir, 'bench100'), exist_ok=True)
buf4k = bytearray(b'a' * 4096)
buf256k = bytearray(b'b' * 262144)
out = {}

def write_one(p, buf, seq):
    struct.pack_into('<I', buf, 0, seq)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    try:
        os.write(fd, buf)
        if mode in ('local', 'volume'):
            os.fsync(fd)
    finally:
        os.close(fd)

out['write1_4k_local'] = run_timed(ITERS, WARMUP, lambda seq: write_one(os.path.join(target_dir, 'single_4k.txt'), buf4k, seq))
out['write1_256k_local'] = run_timed(ITERS, WARMUP, lambda seq: write_one(os.path.join(target_dir, 'single_256k.bin'), buf256k, seq))

def w100_4k(seq):
    for j in range(100):
        p = os.path.join(target_dir, 'bench100', f'f_{j}.txt')
        struct.pack_into('<I', buf4k, 0, seq * 1000 + j)
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
        try:
            os.write(fd, buf4k)
            if mode == 'local':
                os.fsync(fd)
        finally:
            os.close(fd)
    if mode == 'volume':
        subprocess.run(['sync', '-f', target_dir], check=True)

out['write100_4k_local'] = run_timed(BATCH_ITERS, WARMUP, w100_4k)

if mode == 'brainfs':
    subprocess.run([brainfs_bin, 'flush', target_dir], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    def w1_4k_flush(seq):
        struct.pack_into('<I', buf4k, 4, seq)
        with open(os.path.join(target_dir, 'single_4k_flush.txt'), 'wb') as f: f.write(buf4k)
        subprocess.run([brainfs_bin, 'flush', target_dir], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    def w1_256k_flush(seq):
        struct.pack_into('<I', buf256k, 4, seq)
        with open(os.path.join(target_dir, 'single_256k_flush.bin'), 'wb') as f: f.write(buf256k)
        subprocess.run([brainfs_bin, 'flush', target_dir], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    def w100_4k_flush(seq):
        for j in range(100):
            struct.pack_into('<I', buf4k, 8, seq * 1000 + j)
            with open(os.path.join(target_dir, 'bench100', f'd_{j}.txt'), 'wb') as f: f.write(buf4k)
        subprocess.run([brainfs_bin, 'flush', target_dir], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    out['write1_4k_durable_flush'] = run_timed(ITERS, WARMUP, w1_4k_flush)
    out['write1_256k_durable_flush'] = run_timed(ITERS, WARMUP, w1_256k_flush)
    out['write100_4k_durable_flush'] = run_timed(BATCH_ITERS, WARMUP, w100_4k_flush)

warm_4k = os.path.join(target_dir, seed_dir, 'warm_4k.txt') if (mode == 'brainfs' and seed_dir) else os.path.join(target_dir, 'single_4k.txt')
warm_256k = os.path.join(target_dir, seed_dir, 'warm_256k.bin') if (mode == 'brainfs' and seed_dir) else os.path.join(target_dir, 'single_256k.bin')
warm_prefix = os.path.join(target_dir, seed_dir, 'warm_batch_') if (mode == 'brainfs' and seed_dir) else os.path.join(target_dir, 'bench100', 'f_')

def read_len(p, expected):
    with open(p, 'rb') as f:
        assert len(f.read()) == expected

out['read1_4k_warm'] = run_timed(ITERS, WARMUP, lambda _: read_len(warm_4k, 4096))
out['read1_256k_warm'] = run_timed(ITERS, WARMUP, lambda _: read_len(warm_256k, 262144))
out['read100_4k_warm'] = run_timed(ITERS, WARMUP, lambda _: [read_len(f'{warm_prefix}{j}.txt', 4096) for j in range(100)])
print(json.dumps(out))
`;
}

async function seedWorkspaceFiles(hostFs, dirName) {
  const turn = hostFs.beginTurn({ sessionId: "seed-cold", turnId: `seed-${dirName}` });
  const items = [
    { path: `${dirName}/cold_4k.txt`, content: Buffer.alloc(4096, 0x78) },
    { path: `${dirName}/cold_256k.bin`, content: Buffer.alloc(262144, 0x79) },
    { path: `${dirName}/warm_4k.txt`, content: Buffer.alloc(4096, 0x77) },
    { path: `${dirName}/warm_256k.bin`, content: Buffer.alloc(262144, 0x76) },
  ];
  for (let j = 0; j < 100; j += 1) {
    items.push({
      path: `${dirName}/warm_batch_${j}.txt`,
      content: Buffer.alloc(4096, 0x41 + (j % 26)),
    });
  }
  await turn.writeFiles(items);
  await turn.commit(`seed ${dirName}`);
}

let activeCleanup = null;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const selectedSuites = {};
  for (const name of opts.only) {
    selectedSuites[name] = SUITE_WORKLOADS[name];
  }

  if (opts.dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          sandboxTimeoutMs: SANDBOX_TIMEOUT_MS,
          snapshotExpirationMs: SNAPSHOT_EXPIRATION_MS,
          modalPollMs: opts.modalPollMs,
          signalHandlers: SIGNAL_HANDLERS,
          iters: opts.iters,
          warmup: opts.warmup,
          batchIters: opts.batchIters,
          skipSnapshot: opts.skipSnapshot,
          suites: selectedSuites,
        },
        null,
        2,
      ),
    );
    return;
  }

  ensureReleaseNativeAddon();
  const [{ BrainFs }, { createGatewayHandler, mintGatewayToken }] = await Promise.all([
    import("@braingrid/brainfs"),
    import("@braingrid/brainfs/gateway"),
  ]);

  const cleanup = createCleanupTracker();
  activeCleanup = cleanup;
  let signalDrainStarted = false;
  for (const sig of SIGNAL_HANDLERS) {
    const exitCode = sig === "SIGINT" ? 130 : 143;
    process.on(sig, () => {
      cleanup.markSignalShutdown();
      if (signalDrainStarted) {
        console.error(
          `Signal ${sig} received while draining resources; waiting for active teardown to finish...`,
        );
        return;
      }
      signalDrainStarted = true;
      void cleanup.drainAll().finally(() => {
        if (cleanup.stats.errors.length > 0) {
          console.error(`Cleanup errors during ${sig}: ${cleanup.stats.errors.join("; ")}`);
        }
        process.exit(exitCode);
      });
    });
  }

  const results = {
    measuredAt: new Date().toISOString(),
    config: {
      iters: opts.iters,
      warmup: opts.warmup,
      batchIters: opts.batchIters,
      modalPollMs: opts.modalPollMs,
      skipSnapshot: opts.skipSnapshot,
      sandboxTimeoutMs: SANDBOX_TIMEOUT_MS,
      only: opts.only,
    },
    brainfsHost: {},
    coLocatedMount: {},
    vercel: {},
    modal: {},
    resources: {
      containerId: null,
      containerName: null,
      gatewayPort: null,
      localMountpoint: null,
      canonicalLocalMountpoint: null,
      ngrokPid: null,
      vercelSandboxIds: [],
      vercelSnapshotId: null,
      modalSandboxIds: [],
      modalVolumeId: null,
    },
    cleanup: cleanup.stats,
  };

  const needsGateway =
    opts.only.includes("coLocatedMount") ||
    opts.only.includes("vercel") ||
    opts.only.includes("modal");
  const needsTunnel = opts.only.includes("vercel") || opts.only.includes("modal");

  const usedExternalDb = Boolean(opts.dbUrl);
  const createdWorkspaces = new Set();
  let databaseUrl = opts.dbUrl;
  let releasePg = async () => {};
  let releaseExternalWorkspaces = async () => {};
  let releaseGateway = async () => {};
  let releaseTunnel = async () => {};

  const openBenchWorkspace = async (workspaceId, extraOpts = {}) => {
    createdWorkspaces.add(workspaceId);
    return BrainFs.open({
      workspaceId,
      databaseUrl,
      ...extraOpts,
    });
  };

  try {
    if (!databaseUrl) {
      const pg = await startPostgresContainer(cleanup);
      databaseUrl = pg.url;
      releasePg = pg.releasePg;
      results.resources.containerId = pg.cid;
      results.resources.containerName = pg.name;
    } else if (usedExternalDb) {
      releaseExternalWorkspaces = cleanup.register(
        "external-db-workspaces",
        async () => {
          await deleteBenchmarkWorkspaces(databaseUrl, [...createdWorkspaces]);
        },
        "workspacesDeleted",
      );
    }

    await openBenchWorkspace(`kernos-bench-init-${randomUUID().slice(0, 6)}`, {
      migrate: true,
      maxBytes: 1024 * 1024 * 1024,
    });

    const buf4k = Buffer.alloc(4096, 0x61);
    const buf256k = Buffer.alloc(262144, 0x62);
    const cloudSecret = `cloud-fs-bench-secret-${randomUUID()}`;

    if (opts.only.includes("brainfsHost")) {
      cleanup.assertAlive();
      const hostWs = `kernos-host-bench-${randomUUID().slice(0, 6)}`;
      const hostFs = await openBenchWorkspace(hostWs, {
        maxBytes: 1024 * 1024 * 1024,
      });

      results.brainfsHost.warmOpenTurnMs = await benchAsync(
        opts.iters,
        opts.warmup,
        async (_seq, tag) => {
          const h = await openBenchWorkspace(`${hostWs}-open-${tag}`);
          h.beginTurn({ sessionId: "s", turnId: "t" });
        },
      );

      results.brainfsHost.write1_4k = await benchAsync(
        opts.iters,
        opts.warmup,
        async (seq, tag) => {
          const b = Buffer.from(buf4k);
          b.writeUInt32LE(seq, 0);
          const t = hostFs.beginTurn({ sessionId: "bench", turnId: `w1-4k-${tag}` });
          await t.writeFile("bench/single_4k.txt", b);
          await t.commit("w1 4k");
        },
      );

      results.brainfsHost.write1_256k = await benchAsync(
        opts.iters,
        opts.warmup,
        async (seq, tag) => {
          const b = Buffer.from(buf256k);
          b.writeUInt32LE(seq, 0);
          const t = hostFs.beginTurn({ sessionId: "bench", turnId: `w1-256k-${tag}` });
          await t.writeFile("bench/single_256k.bin", b);
          await t.commit("w1 256k");
        },
      );

      results.brainfsHost.read1_4k = await benchAsync(opts.iters, opts.warmup, async () => {
        const b = await hostFs.readFile("bench/single_4k.txt");
        if (b.length !== 4096) throw new Error("bad 4k read");
      });

      results.brainfsHost.read1_256k = await benchAsync(opts.iters, opts.warmup, async () => {
        const b = await hostFs.readFile("bench/single_256k.bin");
        if (b.length !== 262144) throw new Error("bad 256k read");
      });

      results.brainfsHost.write100_4k = await benchAsync(
        opts.batchIters,
        opts.warmup,
        async (seq, tag) => {
          const items = Array.from({ length: 100 }, (_, j) => {
            const b = Buffer.from(buf4k);
            b.writeUInt32LE(seq * 1000 + j, 0);
            return { path: `bench100/f_${j}.txt`, content: b };
          });
          const t = hostFs.beginTurn({ sessionId: "bench", turnId: `w100-4k-${tag}` });
          await t.writeFiles(items);
          await t.commit("w100 4k");
        },
      );

      const paths100 = Array.from({ length: 100 }, (_, j) => `bench100/f_${j}.txt`);
      results.brainfsHost.read100_4k = await benchAsync(opts.iters, opts.warmup, async () => {
        const res = await hostFs.readFiles(paths100);
        if (res.length !== 100 || res[0]?.length !== 4096) throw new Error("bad 100 read");
      });
    }

    let gatewayServer = null;
    let tunnel = null;

    if (needsGateway) {
      const gateway = createGatewayHandler({ databaseUrl, signingSecret: cloudSecret });
      const acquiredGateway = await cleanup.acquire(
        "gateway-server",
        () => gateway.listen(),
        async (srv) => {
          await closeGatewayServer(srv);
        },
        "gatewaysClosed",
      );
      gatewayServer = acquiredGateway.resource;
      releaseGateway = acquiredGateway.release;
      results.resources.gatewayPort = gatewayServer.port;
    }

    if (needsTunnel && gatewayServer) {
      const acquiredTunnel = await cleanup.acquire(
        "ngrok-tunnel",
        () => startNgrokHttpsTunnel(gatewayServer.port),
        async (tun) => {
          await tun.stop();
        },
        "tunnelsStopped",
      );
      tunnel = acquiredTunnel.resource;
      releaseTunnel = acquiredTunnel.release;
      results.resources.ngrokPid = tunnel.pid;
    }

    if (opts.only.includes("coLocatedMount") && gatewayServer) {
      cleanup.assertAlive();
      const localBin = resolveBinary(
        "BRAINFS_BIN",
        ["target/release/brainfs", "target/debug/brainfs"],
        "run pnpm build first",
      );
      const localWs = `kernos-coloc-${randomUUID().slice(0, 6)}`;
      const localFs = await openBenchWorkspace(localWs);
      await seedWorkspaceFiles(localFs, "cold_coloc");
      const localTok = await mintGatewayToken({
        databaseUrl,
        signingSecret: cloudSecret,
        workspaceId: localWs,
        sessionId: "coloc-s1",
      });

      const parentDir = mkdtempSync(join(tmpdir(), "brainfs-coloc-"));
      const mntDir = join(parentDir, "ws");
      mkdirSync(mntDir, { recursive: true });
      const canonicalMntDir = realpathSync(mntDir);
      const runtimeDir = mountRuntimeDirFor(canonicalMntDir);
      results.resources.localMountpoint = mntDir;
      results.resources.canonicalLocalMountpoint = canonicalMntDir;
      const mountEnv = {
        PATH: `/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: parentDir,
        TMPDIR: tmpdir(),
        BRAINFS_GATEWAY_URL: gatewayServer.url,
        BRAINFS_TOKEN: localTok.accessToken,
        BRAINFS_REFRESH_TOKEN: localTok.refreshToken,
      };

      const releaseMount = cleanup.register(
        "local-mount",
        async () => {
          try {
            execFileSync(localBin, ["unmount", "--force", mntDir], {
              env: mountEnv,
              stdio: "ignore",
            });
          } catch {
            // Daemon may not have mounted yet or may have unmounted itself on terminal SIGINT;
            // the kernel mount-table check below is authoritative.
          }
          const mountTable = execFileSync("mount", [], { encoding: "utf8" });
          if (
            mountTable.includes(` on ${mntDir} `) ||
            mountTable.includes(` on ${canonicalMntDir} `)
          ) {
            throw new Error(`Mountpoint ${mntDir} remained active in kernel mount table`);
          }
          rmSync(parentDir, { recursive: true, force: true });
          rmSync(runtimeDir, { recursive: true, force: true });
        },
        "localMountsUnmounted",
      );

      try {
        const mt0 = performance.now();
        execFileSync(localBin, ["mount", "--daemon", "--auto-sync-ms", "0", mntDir], {
          env: mountEnv,
        });
        results.coLocatedMount.mountAttachMs = formatLatencyMs(performance.now() - mt0);

        const c0 = performance.now();
        const cold4k = readFileSync(join(mntDir, "cold_coloc/cold_4k.txt"));
        if (cold4k.length !== 4096) throw new Error("bad co-located cold 4k read");
        results.coLocatedMount.read1_4k_cold_ms = formatLatencyMs(performance.now() - c0);

        const c1 = performance.now();
        const cold256k = readFileSync(join(mntDir, "cold_coloc/cold_256k.bin"));
        if (cold256k.length !== 262144) throw new Error("bad co-located cold 256k read");
        results.coLocatedMount.read1_256k_cold_ms = formatLatencyMs(performance.now() - c1);

        readFileSync(join(mntDir, "cold_coloc/warm_4k.txt"));
        readFileSync(join(mntDir, "cold_coloc/warm_256k.bin"));
        for (let j = 0; j < 100; j += 1) {
          readFileSync(join(mntDir, `cold_coloc/warm_batch_${j}.txt`));
        }
        results.coLocatedMount.read1_4k_warm = await benchAsync(
          opts.iters,
          opts.warmup,
          async () => {
            if (readFileSync(join(mntDir, "cold_coloc/warm_4k.txt")).length !== 4096) {
              throw new Error("short warm 4k read");
            }
          },
        );
        results.coLocatedMount.read1_256k_warm = await benchAsync(
          opts.iters,
          opts.warmup,
          async () => {
            if (readFileSync(join(mntDir, "cold_coloc/warm_256k.bin")).length !== 262144) {
              throw new Error("short warm 256k read");
            }
          },
        );
        results.coLocatedMount.read100_4k_warm = await benchAsync(
          opts.iters,
          opts.warmup,
          async () => {
            for (let j = 0; j < 100; j += 1) {
              if (readFileSync(join(mntDir, `cold_coloc/warm_batch_${j}.txt`)).length !== 4096) {
                throw new Error("short warm 100 read");
              }
            }
          },
        );

        results.coLocatedMount.write1_4k_durable_flush = await benchAsync(
          opts.iters,
          opts.warmup,
          async (seq) => {
            buf4k.writeUInt32LE(seq, 0);
            writeFileSync(join(mntDir, "s4k.txt"), buf4k);
            execFileSync(localBin, ["flush", mntDir], { env: mountEnv, stdio: "ignore" });
          },
        );
        results.coLocatedMount.write1_256k_durable_flush = await benchAsync(
          opts.iters,
          opts.warmup,
          async (seq) => {
            buf256k.writeUInt32LE(seq, 0);
            writeFileSync(join(mntDir, "s256k.bin"), buf256k);
            execFileSync(localBin, ["flush", mntDir], { env: mountEnv, stdio: "ignore" });
          },
        );
        mkdirSync(join(mntDir, "b100"), { recursive: true });
        results.coLocatedMount.write100_4k_durable_flush = await benchAsync(
          opts.batchIters,
          opts.warmup,
          async (seq) => {
            for (let j = 0; j < 100; j += 1) {
              buf4k.writeUInt32LE(seq * 1000 + j, 4);
              writeFileSync(join(mntDir, "b100", `f_${j}.txt`), buf4k);
            }
            execFileSync(localBin, ["flush", mntDir], { env: mountEnv, stdio: "ignore" });
          },
        );
      } finally {
        await releaseMount();
      }
    }

    if (opts.only.includes("vercel") && tunnel) {
      cleanup.assertAlive();
      const { Sandbox: VercelSandbox } = await import("@vercel/sandbox");
      const linuxMuslBin = resolveBinary(
        "BRAINFS_LINUX_MUSL_BIN",
        ["target/x86_64-unknown-linux-musl/release/brainfs"],
        "run cargo zigbuild --release --target x86_64-unknown-linux-musl -p brainfs-cli",
      );
      const vercelWs = `kernos-vercel-bench-${randomUUID().slice(0, 6)}`;
      const vercelHostFs = await openBenchWorkspace(vercelWs, {
        maxBytes: 1024 * 1024 * 1024,
      });
      await seedWorkspaceFiles(vercelHostFs, "cold_vercel");
      const vercelToken = await mintGatewayToken({
        databaseUrl,
        signingSecret: cloudSecret,
        workspaceId: vercelWs,
        sessionId: "vercel-bench-s1",
      });

      const vercelCreds = await resolveVercelCredentials();
      const muslBytes = readFileSync(linuxMuslBin);
      const guestNodeScript = buildInGuestNodeBench(opts.iters, opts.warmup, opts.batchIters);

      let vsbStoppedBySnapshot = false;
      const vBootT0 = performance.now();
      const acquiredVsb = await cleanup.acquire(
        "vercel-sandbox-a",
        () =>
          VercelSandbox.create({
            ...vercelCreds,
            timeout: SANDBOX_TIMEOUT_MS,
            env: {
              BRAINFS_GATEWAY_URL: tunnel.url,
              BRAINFS_TOKEN: vercelToken.accessToken,
              BRAINFS_REFRESH_TOKEN: vercelToken.refreshToken,
            },
          }),
        async (sandbox) => {
          if (!vsbStoppedBySnapshot) {
            await sandbox.stop({ blocking: true });
            cleanup.stats.vercelSandboxesStopped += 1;
          }
        },
      );
      const vsb = acquiredVsb.resource;
      const releaseVsb = acquiredVsb.release;
      results.resources.vercelSandboxIds.push(vsb.sandboxId);
      results.vercel.coldCreateMs = formatLatencyMs(performance.now() - vBootT0);

      let releaseSnapshot = async () => {};
      let releaseVsbFromSnap = async () => {};

      try {
        await vsb.mkDir("/vercel/sandbox/bench100");
        results.vercel.hostSdk_write1_4k = await benchAsync(
          opts.iters,
          opts.warmup,
          async (seq) => {
            const b = Buffer.from(buf4k);
            b.writeUInt32LE(seq, 0);
            await vsb.fs.writeFile("/vercel/sandbox/single_4k.txt", b);
          },
        );
        results.vercel.hostSdk_write1_256k = await benchAsync(
          opts.iters,
          opts.warmup,
          async (seq) => {
            const b = Buffer.from(buf256k);
            b.writeUInt32LE(seq, 0);
            await vsb.fs.writeFile("/vercel/sandbox/single_256k.bin", b);
          },
        );
        results.vercel.hostSdk_read1_4k = await benchAsync(opts.iters, opts.warmup, async () => {
          const b = await vsb.fs.readFile("/vercel/sandbox/single_4k.txt");
          if (b.length !== 4096) throw new Error("vercel 4k read");
        });
        results.vercel.hostSdk_read1_256k = await benchAsync(opts.iters, opts.warmup, async () => {
          const b = await vsb.fs.readFile("/vercel/sandbox/single_256k.bin");
          if (b.length !== 262144) throw new Error("vercel 256k read");
        });
        results.vercel.hostSdk_write100_4k = await benchAsync(
          opts.batchIters,
          opts.warmup,
          async (seq) => {
            const files = Array.from({ length: 100 }, (_, j) => {
              const b = Buffer.from(buf4k);
              b.writeUInt32LE(seq * 1000 + j, 0);
              return { path: `/vercel/sandbox/bench100/f_${j}.txt`, content: b };
            });
            await vsb.writeFiles(files);
          },
        );
        results.vercel.hostSdk_read100_4k_conc16 = await benchAsync(
          opts.batchIters,
          opts.warmup,
          async () => {
            await mapLimit(
              Array.from({ length: 100 }, (_, j) => `/vercel/sandbox/bench100/f_${j}.txt`),
              16,
              async (p) => {
                const b = await vsb.fs.readFile(p);
                if (b.length !== 4096) throw new Error("vercel 100 read");
              },
            );
          },
        );

        await vsb.writeFiles([
          { path: "/tmp/bench-guest.js", content: guestNodeScript },
          { path: "/tmp/brainfs", content: muslBytes, mode: 0o755 },
        ]);

        const vLocalRun = await vsb.runCommand("node", [
          "/tmp/bench-guest.js",
          "/tmp/native_fs",
          "local",
        ]);
        if (vLocalRun.exitCode !== 0) {
          throw new Error(`Vercel local bench failed: ${await vLocalRun.stderr()}`);
        }
        results.vercel.inVmNativeDisk = JSON.parse((await vLocalRun.stdout()).trim());

        const vMountT0 = performance.now();
        const vMountRes = await vsb.runCommand({
          cmd: "sh",
          args: [
            "-lc",
            "cp /tmp/brainfs /usr/local/bin/brainfs && chmod 0755 /usr/local/bin/brainfs && mkdir -p /workspace && chmod 0777 /workspace && /usr/local/bin/brainfs mount --daemon --auto-sync-ms 0 /workspace && grep '/workspace fuse' /proc/mounts",
          ],
          sudo: true,
          env: {
            BRAINFS_GATEWAY_URL: tunnel.url,
            BRAINFS_TOKEN: vercelToken.accessToken,
            BRAINFS_REFRESH_TOKEN: vercelToken.refreshToken,
          },
        });
        results.vercel.brainfsMountAttachMs = formatLatencyMs(performance.now() - vMountT0);
        if (vMountRes.exitCode !== 0) {
          throw new Error(
            `Vercel FUSE mount failed: ${await vMountRes.stderr()} / ${await vMountRes.stdout()}`,
          );
        }

        const vFuseRun = await vsb.runCommand({
          cmd: "node",
          args: ["/tmp/bench-guest.js", "/workspace", "brainfs", "cold_vercel"],
          sudo: true,
          env: {
            BRAINFS_GATEWAY_URL: tunnel.url,
            BRAINFS_TOKEN: vercelToken.accessToken,
            BRAINFS_REFRESH_TOKEN: vercelToken.refreshToken,
          },
        });
        if (vFuseRun.exitCode !== 0) {
          throw new Error(
            `Vercel FUSE bench failed: ${await vFuseRun.stderr()} / ${await vFuseRun.stdout()}`,
          );
        }
        results.vercel.inVmBrainfsFuse = JSON.parse((await vFuseRun.stdout()).trim());

        const sseT0 = performance.now();
        const hostTurn = vercelHostFs.beginTurn({ sessionId: "host-sse", turnId: "sse-1" });
        await hostTurn.writeFile("live_from_host.txt", "hello-vercel-sse\n");
        await hostTurn.commit("sse push");
        while (true) {
          const check = await vsb.runCommand({
            cmd: "sh",
            args: [
              "-lc",
              "test -f /workspace/live_from_host.txt && cat /workspace/live_from_host.txt",
            ],
            sudo: true,
          });
          if (check.exitCode === 0 && (await check.stdout()) === "hello-vercel-sse\n") break;
          if (performance.now() - sseT0 > 15_000) throw new Error("Vercel SSE delivery timeout");
          await sleep(50);
        }
        results.vercel.hostToMountedSandboxSseMs = formatLatencyMs(performance.now() - sseT0);

        const vUnmountRes = await vsb.runCommand({
          cmd: "/usr/local/bin/brainfs",
          args: ["unmount", "--force", "/workspace"],
          sudo: true,
        });
        if (vUnmountRes.exitCode !== 0) {
          throw new Error(`Vercel FUSE unmount failed: ${await vUnmountRes.stderr()}`);
        }

        const vHealthRun = await vsb.runCommand("node", [
          "-e",
          `const {performance}=require('node:perf_hooks');(async()=>{const s=[];for(let i=0;i<6;i++){const t=performance.now();const r=await fetch(process.env.BRAINFS_GATEWAY_URL+'/healthz');if(!r.ok)throw new Error('healthz '+r.status);await r.text();if(i>0)s.push(Number((performance.now()-t).toFixed(2)));}s.sort((a,b)=>a-b);console.log(JSON.stringify({p50:s[2],samples:s}));})()`,
        ]);
        if (vHealthRun.exitCode !== 0) {
          throw new Error(`Vercel healthz RTT probe failed: ${await vHealthRun.stderr()}`);
        }
        results.vercel.gatewayHttpsRttMs = JSON.parse((await vHealthRun.stdout()).trim());

        if (!opts.skipSnapshot) {
          await vsb.fs.writeFile("/vercel/sandbox/handoff.txt", "persisted-via-snapshot\n");
          const snapT0 = performance.now();
          const acquiredSnapshot = await cleanup.acquire(
            "vercel-snapshot",
            async () => {
              const snap = await vsb.snapshot({ expiration: SNAPSHOT_EXPIRATION_MS });
              vsbStoppedBySnapshot = true;
              return snap;
            },
            async (snap) => {
              await snap.delete();
            },
            "snapshotsDeleted",
          );
          const vercelSnapshot = acquiredSnapshot.resource;
          releaseSnapshot = acquiredSnapshot.release;
          results.resources.vercelSnapshotId = vercelSnapshot.snapshotId;
          results.vercel.nativeSnapshotCreateMs = formatLatencyMs(performance.now() - snapT0);

          const restoreT0 = performance.now();
          const acquiredVsbFromSnap = await cleanup.acquire(
            "vercel-sandbox-b",
            () =>
              VercelSandbox.create({
                ...vercelCreds,
                timeout: SANDBOX_TIMEOUT_MS,
                source: { type: "snapshot", snapshotId: vercelSnapshot.snapshotId },
              }),
            async (sandbox) => {
              await sandbox.stop({ blocking: true });
            },
            "vercelSandboxesStopped",
          );
          const vsbFromSnap = acquiredVsbFromSnap.resource;
          releaseVsbFromSnap = acquiredVsbFromSnap.release;
          results.resources.vercelSandboxIds.push(vsbFromSnap.sandboxId);

          const snapRead = await vsbFromSnap.fs.readFile("/vercel/sandbox/handoff.txt", "utf8");
          if (snapRead !== "persisted-via-snapshot\n") {
            throw new Error("Vercel snapshot content mismatch");
          }
          results.vercel.nativeSnapshotBootAndReadMs = formatLatencyMs(
            performance.now() - restoreT0,
          );
          results.vercel.nativeCrossSandboxTotalMs = formatLatencyMs(
            results.vercel.nativeSnapshotCreateMs + results.vercel.nativeSnapshotBootAndReadMs,
          );
        }
      } finally {
        await releaseVsbFromSnap();
        await releaseVsb();
        await releaseSnapshot();
      }
    }

    if (opts.only.includes("modal") && tunnel) {
      cleanup.assertAlive();
      const { ModalClient } = await import("modal");
      const linuxMuslBin = resolveBinary(
        "BRAINFS_LINUX_MUSL_BIN",
        ["target/x86_64-unknown-linux-musl/release/brainfs"],
        "run cargo zigbuild --release --target x86_64-unknown-linux-musl -p brainfs-cli",
      );
      const modalWs = `kernos-modal-bench-${randomUUID().slice(0, 6)}`;
      const modalHostFs = await openBenchWorkspace(modalWs, {
        maxBytes: 1024 * 1024 * 1024,
      });
      await seedWorkspaceFiles(modalHostFs, "cold_modal");
      const modalToken = await mintGatewayToken({
        databaseUrl,
        signingSecret: cloudSecret,
        workspaceId: modalWs,
        sessionId: "modal-bench-s1",
      });

      const acquiredModalClient = await cleanup.acquire(
        "modal-client",
        () => resolveModalClient(ModalClient),
        async (client) => {
          client.close();
        },
        "modalClientsClosed",
      );
      const modal = acquiredModalClient.resource;
      const releaseModalClient = acquiredModalClient.release;

      let releaseVol = async () => {};
      let releaseMsb = async () => {};
      let releaseMsb2 = async () => {};

      try {
        const app = await modal.apps.fromName("brainfs-ci-sandboxes", { createIfMissing: true });
        const image = modal.images.fromRegistry("python:3.12-slim");
        const acquiredVol = await cleanup.acquire(
          "modal-ephemeral-volume",
          () => modal.volumes.ephemeral(),
          async (volume) => {
            volume.closeEphemeral();
            await deleteModalVolumeById(modal, volume.volumeId);
          },
          "modalVolumesClosed",
        );
        const vol = acquiredVol.resource;
        releaseVol = acquiredVol.release;
        results.resources.modalVolumeId = vol.volumeId;

        const guestPyScript = buildInGuestPythonBench(opts.iters, opts.warmup, opts.batchIters);

        const mBootT0 = performance.now();
        const acquiredMsb = await cleanup.acquire(
          "modal-sandbox-a",
          () =>
            modal.sandboxes.create(app, image, {
              timeoutMs: SANDBOX_TIMEOUT_MS,
              volumes: { "/mnt/vol": vol },
              env: {
                BRAINFS_GATEWAY_URL: tunnel.url,
                BRAINFS_TOKEN: modalToken.accessToken,
                BRAINFS_REFRESH_TOKEN: modalToken.refreshToken,
              },
            }),
          async (sandbox) => {
            await sandbox.terminate({ wait: true });
          },
          "modalSandboxesTerminated",
        );
        const msb = acquiredMsb.resource;
        releaseMsb = acquiredMsb.release;
        results.resources.modalSandboxIds.push(msb.sandboxId);
        results.modal.coldCreateWithVolumeMs = formatLatencyMs(performance.now() - mBootT0);

        await msb.filesystem.makeDirectory("/mnt/vol/host_bench100", { createParents: true });
        results.modal.hostSdk_write1_4k = await benchAsync(opts.iters, opts.warmup, async (seq) => {
          const b = Buffer.from(buf4k);
          b.writeUInt32LE(seq, 0);
          await msb.filesystem.writeBytes(b, "/mnt/vol/host_single_4k.txt");
        });
        results.modal.hostSdk_write1_256k = await benchAsync(
          opts.iters,
          opts.warmup,
          async (seq) => {
            const b = Buffer.from(buf256k);
            b.writeUInt32LE(seq, 0);
            await msb.filesystem.writeBytes(b, "/mnt/vol/host_single_256k.bin");
          },
        );
        results.modal.hostSdk_read1_4k = await benchAsync(opts.iters, opts.warmup, async () => {
          const b = await msb.filesystem.readBytes("/mnt/vol/host_single_4k.txt");
          if (b.byteLength !== 4096) throw new Error("modal 4k read");
        });
        results.modal.hostSdk_read1_256k = await benchAsync(opts.iters, opts.warmup, async () => {
          const b = await msb.filesystem.readBytes("/mnt/vol/host_single_256k.bin");
          if (b.byteLength !== 262144) throw new Error("modal 256k read");
        });
        results.modal.hostSdk_write100_4k_conc16 = await benchAsync(
          opts.batchIters,
          opts.warmup,
          async (seq) => {
            await mapLimit(
              Array.from({ length: 100 }, (_, j) => j),
              16,
              async (j) => {
                const b = Buffer.from(buf4k);
                b.writeUInt32LE(seq * 1000 + j, 0);
                await msb.filesystem.writeBytes(b, `/mnt/vol/host_bench100/f_${j}.txt`);
              },
            );
          },
        );
        results.modal.hostSdk_read100_4k_conc16 = await benchAsync(
          opts.batchIters,
          opts.warmup,
          async () => {
            await mapLimit(
              Array.from({ length: 100 }, (_, j) => `/mnt/vol/host_bench100/f_${j}.txt`),
              16,
              async (p) => {
                const b = await msb.filesystem.readBytes(p);
                if (b.byteLength !== 4096) throw new Error("modal 100 read");
              },
            );
          },
        );

        await msb.filesystem.writeText(guestPyScript, "/tmp/bench_guest.py");
        await msb.filesystem.copyFromLocal(linuxMuslBin, "/usr/local/bin/brainfs");
        const chmodP = await msb.exec(["chmod", "0755", "/usr/local/bin/brainfs"]);
        if ((await chmodP.wait()) !== 0) {
          throw new Error(`Modal chmod failed: ${await chmodP.stderr.readText()}`);
        }

        const mHealthP = await msb.exec([
          "python3",
          "-c",
          "import json,os,time,urllib.request; u=os.environ['BRAINFS_GATEWAY_URL']+'/healthz'; s=[]\nfor i in range(6):\n t=time.perf_counter_ns(); urllib.request.urlopen(u).read()\n if i>0: s.append(round((time.perf_counter_ns()-t)/1e6,2))\ns.sort(); print(json.dumps({'p50':s[2],'samples':s}))",
        ]);
        if ((await mHealthP.wait()) !== 0) {
          throw new Error(`Modal healthz RTT probe failed: ${await mHealthP.stderr.readText()}`);
        }
        results.modal.gatewayHttpsRttMs = JSON.parse((await mHealthP.stdout.readText()).trim());

        // Where Modal placed this sandbox: the region, cloud and kernel the figures come from.
        const mRuntimeP = await msb.exec([
          "python3",
          "-c",
          "import json,os,platform; print(json.dumps({'region':os.environ.get('MODAL_REGION'),'cloudProvider':os.environ.get('MODAL_CLOUD_PROVIDER'),'kernel':platform.release()}))",
        ]);
        if ((await mRuntimeP.wait()) !== 0) {
          throw new Error(`Modal runtime probe failed: ${await mRuntimeP.stderr.readText()}`);
        }
        results.modal.runtime = JSON.parse((await mRuntimeP.stdout.readText()).trim());

        const pLocal = await msb.exec([
          "python3",
          "/tmp/bench_guest.py",
          "/tmp/native_overlay",
          "local",
        ]);
        if ((await pLocal.wait()) !== 0) {
          throw new Error(await pLocal.stderr.readText());
        }
        results.modal.inSandboxOverlayFs = JSON.parse((await pLocal.stdout.readText()).trim());

        const pVol = await msb.exec([
          "python3",
          "/tmp/bench_guest.py",
          "/mnt/vol/in_guest",
          "volume",
        ]);
        if ((await pVol.wait()) !== 0) {
          throw new Error(await pVol.stderr.readText());
        }
        results.modal.inSandboxModalVolume = JSON.parse((await pVol.stdout.readText()).trim());

        const mSyncT0 = performance.now();
        const pAuto = await msb.exec([
          "/usr/local/bin/brainfs",
          "mount",
          "--auto",
          "--daemon",
          "--auto-sync-ms",
          "0",
          "/workspace",
        ]);
        if ((await pAuto.wait()) !== 0) {
          throw new Error(await pAuto.stderr.readText());
        }
        results.modal.brainfsAutoSyncAttachMs = formatLatencyMs(performance.now() - mSyncT0);

        const pSyncBench = await msb.exec([
          "python3",
          "/tmp/bench_guest.py",
          "/workspace",
          "brainfs",
          "cold_modal",
        ]);
        if ((await pSyncBench.wait()) !== 0) {
          throw new Error(await pSyncBench.stderr.readText());
        }
        results.modal.inSandboxBrainfsAutoSync = JSON.parse(
          (await pSyncBench.stdout.readText()).trim(),
        );

        const handoffT0 = performance.now();
        const pVolWrite = await msb.exec([
          "sh",
          "-lc",
          "printf 'modal-vol-handoff\\n' > /mnt/vol/handoff.txt && sync /mnt/vol/handoff.txt && sync -f /mnt/vol",
        ]);
        if ((await pVolWrite.wait()) !== 0) {
          throw new Error(await pVolWrite.stderr.readText());
        }
        const syncWriteMs = formatLatencyMs(performance.now() - handoffT0);

        const sb2BootT0 = performance.now();
        const acquiredMsb2 = await cleanup.acquire(
          "modal-sandbox-b",
          () =>
            modal.sandboxes.create(app, image, {
              timeoutMs: SANDBOX_TIMEOUT_MS,
              volumes: { "/mnt/vol": vol },
            }),
          async (sandbox) => {
            await sandbox.terminate({ wait: true });
          },
          "modalSandboxesTerminated",
        );
        const msb2 = acquiredMsb2.resource;
        releaseMsb2 = acquiredMsb2.release;
        results.resources.modalSandboxIds.push(msb2.sandboxId);
        const secondSandboxBootMs = formatLatencyMs(performance.now() - sb2BootT0);

        const volumeFileVisibleInSandboxB = async (fileName, expected) => {
          const chk = await msb2.exec([
            "sh",
            "-lc",
            `test -f /mnt/vol/${fileName} && cat /mnt/vol/${fileName}`,
          ]);
          return (await chk.wait()) === 0 && (await chk.stdout.readText()) === expected;
        };

        let visibleWhileAlive = false;
        const pollStart = performance.now();
        while (performance.now() - pollStart < opts.modalPollMs) {
          if (await volumeFileVisibleInSandboxB("handoff.txt", "modal-vol-handoff\n")) {
            visibleWhileAlive = true;
            break;
          }
          await sleep(250);
        }
        const propagationWaitMs = formatLatencyMs(performance.now() - pollStart);

        // modal >= 0.11.0 has sandbox.reloadVolumes(). A second file measures how long a write
        // takes to reach the running Sandbox B when B reloads its Volumes before every poll.
        const pVolWriteReload = await msb.exec([
          "sh",
          "-lc",
          "printf 'modal-vol-reload\\n' > /mnt/vol/reload.txt && sync /mnt/vol/reload.txt && sync -f /mnt/vol",
        ]);
        if ((await pVolWriteReload.wait()) !== 0) {
          throw new Error(await pVolWriteReload.stderr.readText());
        }
        const reloadWindowMs = opts.modalPollMs * 2;
        let visibleAfterReload = false;
        let reloadCalls = 0;
        let reloadError = null;
        const reloadStart = performance.now();
        while (performance.now() - reloadStart < reloadWindowMs) {
          try {
            await msb2.reloadVolumes();
            reloadCalls += 1;
          } catch (err) {
            reloadError = String(err?.message ?? err);
          }
          if (await volumeFileVisibleInSandboxB("reload.txt", "modal-vol-reload\n")) {
            visibleAfterReload = true;
            break;
          }
          await sleep(250);
        }
        results.modal.volumeCrossSandbox = {
          syncWriteMs,
          secondSandboxBootMs,
          visibleInRunningSecondSandboxWithinWindow: visibleWhileAlive,
          propagationWaitMs,
          reloadVolumes: {
            windowMs: reloadWindowMs,
            calls: reloadCalls,
            visibleInRunningSecondSandboxWithinWindow: visibleAfterReload,
            propagationWaitMs: formatLatencyMs(performance.now() - reloadStart),
            error: reloadError,
          },
        };
      } finally {
        await releaseMsb2();
        await releaseMsb();
        await releaseVol();
        await releaseModalClient();
      }
    }
  } finally {
    await releaseTunnel();
    await releaseGateway();
    await releaseExternalWorkspaces();
    await releasePg();
    await cleanup.drainAll();
  }

  if (cleanup.stats.pending > 0 || cleanup.stats.failed > 0) {
    throw new Error(
      `Resource cleanup incomplete (pending=${cleanup.stats.pending}, failed=${cleanup.stats.failed}): ${cleanup.stats.errors.join("; ")}`,
    );
  }

  const outJson = JSON.stringify(results, null, 2);
  if (opts.jsonOut) {
    mkdirSync(dirname(opts.jsonOut), { recursive: true });
    writeFileSync(opts.jsonOut, `${outJson}\n`);
  }
  console.log(outJson);
}

function isDirectCliInvocation() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(selfPath);
  } catch {
    return resolve(process.argv[1]) === selfPath;
  }
}

export function handleCliError(
  err,
  cleanup,
  io = {
    error: (...args) => console.error(...args),
    exit: (code) => process.exit(code),
  },
) {
  if (cleanup?.isSignalShuttingDown()) {
    if (!(err instanceof Error && err.message.includes("aborted due to shutdown"))) {
      io.error(err);
    }
    return;
  }
  io.error(err);
  if (cleanup && cleanup.stats.errors.length > 0) {
    io.error(`Cleanup errors: ${cleanup.stats.errors.join("; ")}`);
  }
  io.exit(1);
}

if (isDirectCliInvocation()) {
  main().catch((err) => handleCliError(err, activeCleanup));
}
