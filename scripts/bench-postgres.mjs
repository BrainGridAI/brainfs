#!/usr/bin/env node
/**
 * BrainFS Local-Postgres Performance & Scale Benchmark Harness.
 *
 * Seeds a realistic multi-thousand-file monorepo tree (default: 5,000 files
 * across nested apps/, packages/, and docs/ directories) in PostgreSQL 17 +
 * pgvector, then benchmarks 9 end-to-end workloads covering:
 *   W1  100-File Turn Write + Atomic Commit (on 5,000-file workspace)
 *   W2  Single-File Read + Edit + CAS Commit (on 5,000-file workspace)
 *   W3  100-File Point Read Burst (on 5,000-file workspace)
 *   W4  25x Subtree Prefix Listing (`listFiles("packages/pkg_XX/src")`)
 *   W5  VirtualShell 10-Command Agent Pipeline (on 5,000-file workspace)
 *   W6  Hybrid Search Index (100 Chunks + 1536-d Vector) + 5 RRF Queries
 *   W7  Mount Gateway Delta Tree + 50 Blob/Range GETs (on 5,000-file workspace)
 *   W8  Mount Gateway 25-File Commit + 120-Commit SSE Replay
 *   W9  8-Agent Concurrent Turn Burst (8 x 25 = 200 Files on 5,000-file tree)
 *
 * Also wraps PostgreSQL TCP traffic through an in-process zero-buffering wire
 * counter proxy to measure exact SQL network round trips ('Q' + 'S'), SQL Parse
 * messages ('P'), SQL Execute messages ('E'), and wire KiB per operation.
 *
 * Modes:
 *   Single run (auto-starts ephemeral Docker pgvector:pg17 when --db-url omitted):
 *     pnpm bench
 *     node scripts/bench-postgres.mjs [--repo-root <dir>] [--db-url <url>]
 *       [--tree-files 5000] [--scale 1.0] [--label <name>]
 *       [--compare <baseline.json>] [--json-out <file>] [--md-out <file>]
 *
 *   Multi-scale large-filesystem run (e.g. 1,000 -> 5,000 -> 25,000 files):
 *     pnpm bench:scale
 *     node scripts/bench-postgres.mjs --scale-list 1000,5000,25000
 *
 *   Same-window alternating A/B comparison:
 *     node scripts/bench-postgres.mjs --ab-baseline-root <dev-dir> \
 *       --repo-root <opt-dir> [--ab-rounds 2] [--tree-files 5000] \
 *       [--with-rls] [--assert-max-regression-pct 5]
 *
 *   `--with-rls` migrates the candidate (and single runs) with Postgres row-level
 *   security. `--assert-max-regression-pct <pct>` fails the run when any workload
 *   median (W1..W9, or S1..S3 with --search-bench) regresses more than <pct> percent
 *   against the baseline; search mode also caps S2 and S3 medians at 250 ms. In core
 *   mode W2..W9 may instead regress by 40 us per SQL round trip when that is larger (D42).
 *   With --with-rls in core mode, W2..W9 may instead regress by 250 us per SQL round trip
 *   or 1.5 ms, whichever is larger, and W1 keeps 5% (Q5).
 */

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { platform } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF_PATH = fileURLToPath(import.meta.url);
/** Largest W1 (100-file commit) median of this tree, as a share of the A/B baseline median. */
const W1_MAX_RATIO = 1.05;

export function parseArgs(argv) {
  const opts = {
    repoRoot: process.cwd(),
    abMode: false,
    abRef: "origin/dev",
    abBaselineRoot: "",
    abRounds: 2,
    dbUrl: process.env.BRAINFS_BENCH_DATABASE_URL ?? "",
    pgContainer: process.env.BRAINFS_BENCH_PG_CONTAINER ?? "",
    label: "run",
    compareJson: "",
    jsonOut: "",
    mdOut: "",
    treeFiles: 5000,
    scaleList: [],
    scale: 1,
    searchBench: false,
    searchChunks: 20000,
    searchRuns: 5,
    expectScopedHits: false,
    withRls: false,
    assertMaxRegressionPct: null,
    skipBuild: false,
    quiet: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--repo-root" && argv[i + 1]) {
      opts.repoRoot = path.resolve(argv[++i]);
    } else if (arg === "--ab") {
      opts.abMode = true;
    } else if (arg === "--ab-ref" && argv[i + 1]) {
      opts.abMode = true;
      opts.abRef = argv[++i];
    } else if (arg === "--ab-baseline-root" && argv[i + 1]) {
      opts.abMode = true;
      opts.abBaselineRoot = path.resolve(argv[++i]);
    } else if (arg === "--ab-rounds" && argv[i + 1]) {
      opts.abMode = true;
      opts.abRounds = Math.max(1, Number(argv[++i]) || 2);
    } else if (arg === "--db-url" && argv[i + 1]) {
      opts.dbUrl = argv[++i];
    } else if (arg === "--pg-container" && argv[i + 1]) {
      opts.pgContainer = argv[++i];
    } else if (arg === "--label" && argv[i + 1]) {
      opts.label = argv[++i];
    } else if (arg === "--compare" && argv[i + 1]) {
      opts.compareJson = path.resolve(argv[++i]);
    } else if ((arg === "--json-out" || arg === "--out") && argv[i + 1]) {
      opts.jsonOut = path.resolve(argv[++i]);
    } else if (arg === "--md-out" && argv[i + 1]) {
      opts.mdOut = path.resolve(argv[++i]);
    } else if (arg === "--tree-files" && argv[i + 1]) {
      opts.treeFiles = Math.max(250, Number(argv[++i]) || 5000);
    } else if (arg === "--scale-list" && argv[i + 1]) {
      opts.scaleList = argv[++i]
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 250);
    } else if (arg === "--scale" && argv[i + 1]) {
      opts.scale = Math.max(0.25, Number(argv[++i]) || 1);
    } else if (arg === "--search-bench") {
      opts.searchBench = true;
    } else if (arg === "--search-chunks" && argv[i + 1]) {
      opts.searchBench = true;
      opts.searchChunks = Math.max(100, Number(argv[++i]) || 20000);
    } else if (arg === "--search-runs" && argv[i + 1]) {
      opts.searchRuns = Math.max(1, Number(argv[++i]) || 5);
    } else if (arg === "--expect-scoped-hits") {
      opts.expectScopedHits = true;
    } else if (arg === "--with-rls") {
      opts.withRls = true;
    } else if (arg === "--assert-max-regression-pct" && argv[i + 1]) {
      const raw = argv[++i];
      const pct = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(pct) || pct < 0) {
        throw new Error(
          `invalid threshold for --assert-max-regression-pct: '${raw}' (need a finite number >= 0)`,
        );
      }
      opts.assertMaxRegressionPct = pct;
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--quiet") {
      opts.quiet = true;
    } else {
      throw new Error(`Unknown or incomplete CLI flag '${arg}'. Run with --help for usage.`);
    }
  }
  return opts;
}

/**
 * Refuses a gate input that the selected mode would not use, so a requested regression gate
 * never ends green without being evaluated.
 */
export function checkGateArgs(opts) {
  if (opts.scaleList.length > 0 && !opts.abMode && !opts.searchBench) {
    if (opts.compareJson || opts.assertMaxRegressionPct !== null) {
      throw new Error(
        "--scale-list does not compare runs: drop --compare and --assert-max-regression-pct, or run one --tree-files size",
      );
    }
    return;
  }
  if (opts.abMode) {
    if (opts.compareJson) {
      throw new Error(
        "--compare does not apply to an A/B run, which gates against its own baseline rounds",
      );
    }
    return;
  }
  if (opts.assertMaxRegressionPct !== null && !opts.compareJson) {
    throw new Error(
      "--assert-max-regression-pct needs a baseline: pass --compare <file.json> or --ab-baseline-root <dir>",
    );
  }
  if (opts.compareJson && !existsSync(opts.compareJson)) {
    throw new Error(`--compare baseline not found: ${opts.compareJson}`);
  }
}

/** The argv of one multi-scale child run. */
export function multiScaleChildArgs(opts, dbUrl, fileCount, outPath) {
  const args = [
    SELF_PATH,
    "--skip-build",
    "--quiet",
    "--repo-root",
    opts.repoRoot,
    "--db-url",
    dbUrl,
    "--tree-files",
    String(fileCount),
    "--scale",
    String(opts.scale),
    "--label",
    `scale-${fileCount}`,
    "--json-out",
    outPath,
  ];
  if (opts.withRls) args.push("--with-rls");
  return args;
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node scripts/bench-postgres.mjs [options]",
      "",
      "Options:",
      "  --tree-files <N>          Workspace file count to seed (default: 5000)",
      "  --scale-list <a,b,c>      Run multi-scale suite across file counts (e.g. 1000,5000,25000)",
      "  --ab-baseline-root <dir>  Run alternating A/B rounds against clean baseline checkout",
      "  --ab-rounds <N>           Number of alternating A/B pairs (default: 2)",
      "  --db-url <postgres-url>   Existing local Postgres URL (auto-starts Docker pg17 if omitted)",
      "  --pg-container <name>     Container name for clean schema reset between runs",
      "  --scale <factor>          Iteration multiplier (default: 1.0)",
      "  --search-bench            Run search-only speed gate on 20,000 indexed chunks",
      "  --search-chunks <N>       Indexed chunk count for --search-bench (default: 20000)",
      "  --search-runs <N>         Timed search runs per handle (default: 5)",
      "  --compare <file.json>     Compare against saved JSON benchmark artifact",
      "  --with-rls                Migrate the candidate with Postgres row-level security",
      "  --assert-max-regression-pct <pct>",
      "                            Fail when a workload median regresses more than <pct>%",
      "                            (search mode also caps S2 and S3 at 250 ms)",
      "  --json-out <file.json>    Write structured benchmark results JSON",
      "  --md-out <file.md>        Write Markdown benchmark report",
      "  --skip-build              Reuse already built release N-API addon + dist",
      "",
    ].join("\n"),
  );
}

function buildReleaseAddon(repoRoot, customTargetDir) {
  const targetDir = customTargetDir ? path.resolve(customTargetDir) : path.join(repoRoot, "target");
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: targetDir,
    PATH: `${process.env.HOME ?? ""}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
  };
  execFileSync("cargo", ["build", "--release", "--package", "brainfs-napi", "--locked"], {
    cwd: repoRoot,
    stdio: "inherit",
    env,
  });
  const os = platform();
  const libName =
    os === "darwin"
      ? "libbrainfs_napi.dylib"
      : os === "win32"
        ? "brainfs_napi.dll"
        : "libbrainfs_napi.so";
  const built = path.join(targetDir, "release", libName);
  if (!existsSync(built)) {
    throw new Error(`Expected release addon at ${built}`);
  }
  copyFileSync(built, path.join(repoRoot, "packages", "brainfs", "brainfs.node"));
  const localTsc = path.join(repoRoot, "node_modules", ".bin", "tsc");
  const fallbackRoot = path.resolve(path.dirname(SELF_PATH), "..");
  const tscBin = existsSync(localTsc)
    ? localTsc
    : path.join(fallbackRoot, "node_modules", ".bin", "tsc");
  const typeRootsArg = existsSync(path.join(repoRoot, "node_modules", "@types"))
    ? []
    : ["--typeRoots", path.join(fallbackRoot, "node_modules", "@types")];
  execFileSync(
    tscBin,
    [
      "--rootDir",
      "packages/brainfs/src",
      "--outDir",
      "packages/brainfs/dist",
      "--declaration",
      "--target",
      "ES2023",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--strict",
      "--skipLibCheck",
      "--verbatimModuleSyntax",
      ...typeRootsArg,
      "packages/brainfs/src/index.ts",
      "packages/brainfs/src/ai/index.ts",
      "packages/brainfs/src/gateway/index.ts",
    ],
    { cwd: repoRoot, stdio: "inherit", env },
  );
}

async function startEphemeralPostgres() {
  const cid = execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "-e",
      "POSTGRES_USER=postgres",
      "-e",
      "POSTGRES_PASSWORD=postgres",
      "-e",
      "POSTGRES_DB=brainfs_bench",
      "-p",
      "127.0.0.1::5432",
      "pgvector/pgvector:pg17",
      "-c",
      "max_connections=500",
    ],
    { encoding: "utf8" },
  ).trim();
  const cleanup = registerEphemeralCleanup(cid);
  try {
    const portLine = execFileSync("docker", ["port", cid, "5432/tcp"], {
      encoding: "utf8",
    }).trim();
    const port = portLine.split(":").pop();
    let ready = false;
    for (let i = 0; i < 300; i += 1) {
      try {
        execFileSync(
          "docker",
          ["exec", cid, "psql", "-U", "postgres", "-d", "brainfs_bench", "-tAc", "SELECT 1"],
          { stdio: "ignore" },
        );
        ready = true;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (!ready) {
      throw new Error(`Ephemeral PostgreSQL container ${cid} failed to become ready within 60s`);
    }
    return {
      cid,
      cleanup,
      dbUrl: `postgresql://postgres:postgres@127.0.0.1:${port}/brainfs_bench`,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function registerEphemeralCleanup(cid) {
  const clean = () => {
    try {
      execFileSync("docker", ["rm", "-f", "-v", cid], { stdio: "ignore" });
    } catch {
      // ignore
    }
  };
  const onSigInt = () => {
    clean();
    process.exit(130);
  };
  const onSigTerm = () => {
    clean();
    process.exit(143);
  };
  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);
  return () => {
    process.removeListener("SIGINT", onSigInt);
    process.removeListener("SIGTERM", onSigTerm);
    clean();
  };
}

/**
 * In-process zero-buffering TCP proxy that counts exact Postgres v3 wire
 * protocol messages (`Query` 'Q', `Sync` 'S', `Parse` 'P', `Execute` 'E')
 * and total TCP wire bytes.
 */
async function startPgWireCounterProxy(targetHost, targetPort) {
  const stats = {
    roundTrips: 0,
    statements: 0,
    parses: 0,
    wireBytes: 0,
  };
  const sockets = new Set();

  const server = net.createServer({ noDelay: true }, (clientSock) => {
    clientSock.setNoDelay(true);
    const upstream = net.connect({ host: targetHost, port: targetPort, noDelay: true });
    upstream.setNoDelay(true);
    sockets.add(clientSock);
    sockets.add(upstream);

    let startupDone = false;
    let buf = Buffer.alloc(0);

    clientSock.on("data", (chunk) => {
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

    upstream.on("data", (chunk) => {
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

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const proxyPort = typeof address === "object" && address ? address.port : 0;

  return {
    proxyPort,
    snapshot() {
      return { ...stats };
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * BFS-15 AC20: when the tree under test has `fs_blob_pins`, seed 10,000 inline blobs pinned in
 * 10 scopes after migrate, so commit timing runs against a database that holds pins. A baseline
 * tree without the table runs unchanged. Connects on the raw URL so the seed is not counted in
 * the round-trip metrics.
 */
async function seedBenchPins(rawDbUrl, runId) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: rawDbUrl });
  await client.connect();
  try {
    const exists = await client.query("SELECT to_regclass('fs_blob_pins') IS NOT NULL AS present");
    if (!exists.rows[0]?.present) return 0;
    const tag = `bench-pin:${runId}:`;
    await client.query(
      `INSERT INTO fs_blobs (sha256, byte_size, content, ref_count)
       SELECT encode(sha256(c), 'hex'), length(c), c, 1
       FROM (SELECT convert_to($1 || g::text, 'UTF8') AS c FROM generate_series(1, 10000) AS g) s
       ON CONFLICT (sha256) DO NOTHING`,
      [tag],
    );
    const pinned = await client.query(
      `INSERT INTO fs_blob_pins (scope_id, sha256)
       SELECT 'bench:pins-' || (g % 10)::text, encode(sha256(convert_to($1 || g::text, 'UTF8')), 'hex')
       FROM generate_series(1, 10000) AS g
       ON CONFLICT DO NOTHING`,
      [tag],
    );
    return pinned.rowCount ?? 0;
  } finally {
    await client.end();
  }
}

function makeEmbedding1536(seed) {
  const out = new Array(1536);
  let normSq = 0;
  for (let i = 0; i < 1536; i += 1) {
    const v = Math.sin((seed + 1) * (i + 1) * 0.0173);
    out[i] = v;
    normSq += v * v;
  }
  const inv = 1 / Math.sqrt(normSq || 1);
  for (let i = 0; i < 1536; i += 1) {
    out[i] *= inv;
  }
  return out;
}

const SUBDIRS = ["components", "hooks", "lib", "services", "utils"];

/**
 * Maps file index `0 .. treeFiles - 2` to a realistic nested monorepo path.
 * Scales package count proportionally (~200 files per package, minimum 25 packages)
 * so large workspaces (25,000+ files) maintain realistic directory fanout.
 */
function monorepoPathForIndex(idx, treeFiles = 5000) {
  const pkgCount = Math.max(25, Math.ceil(treeFiles / 200));
  const pkg = String(idx % pkgCount).padStart(2, "0");
  const sub = SUBDIRS[Math.floor(idx / pkgCount) % SUBDIRS.length];
  const modPad = Math.max(4, String(treeFiles).length);
  return `packages/pkg_${pkg}/src/${sub}/mod_${String(idx).padStart(modPad, "0")}.ts`;
}

function makeTsFileContent(idx, rev, treeFiles = 5000) {
  const lines = [
    `// Monorepo module ${monorepoPathForIndex(idx, treeFiles)} (revision ${rev})`,
    `export const MODULE_INDEX = ${idx};`,
    `export const MODULE_REVISION = "${rev}";`,
    `export function computeValue_${idx}(input: number): number {`,
    `  let acc = input + ${idx};`,
  ];
  for (let j = 0; j < 28; j += 1) {
    lines.push(`  acc = ((acc * 31 + ${j + idx}) ^ ${rev.length + j}) >>> 0;`);
  }
  lines.push(`  return acc;`, `}`, ``);
  return lines.join("\n");
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeSamples(id, name, unitCount, unitLabel, samples) {
  const times = samples.map((s) => s.ms).sort((a, b) => a - b);
  const rtts = samples.map((s) => s.roundTrips).sort((a, b) => a - b);
  const stmts = samples.map((s) => s.statements).sort((a, b) => a - b);
  const parses = samples.map((s) => s.parses).sort((a, b) => a - b);
  const wireKiB = samples.map((s) => s.wireBytes / 1024).sort((a, b) => a - b);

  const meanMs = times.reduce((acc, v) => acc + v, 0) / times.length;
  const p50Ms = percentile(times, 50);
  const p95Ms = percentile(times, 95);
  const opsPerSec = p50Ms > 0 ? 1000 / p50Ms : 0;
  const itemsPerSec = p50Ms > 0 ? (unitCount * 1000) / p50Ms : 0;

  return {
    id,
    name,
    runs: samples.length,
    unitCount,
    unitLabel,
    p50Ms: Number(p50Ms.toFixed(3)),
    p95Ms: Number(p95Ms.toFixed(3)),
    meanMs: Number(meanMs.toFixed(3)),
    minMs: Number(times[0].toFixed(3)),
    maxMs: Number(times[times.length - 1].toFixed(3)),
    opsPerSec: Number(opsPerSec.toFixed(2)),
    itemsPerSec: Number(itemsPerSec.toFixed(1)),
    sqlRoundTrips: percentile(rtts, 50),
    sqlStatements: percentile(stmts, 50),
    sqlParses: percentile(parses, 50),
    sqlWireKiB: Number(percentile(wireKiB, 50).toFixed(2)),
  };
}

async function runBenchWorkload({ id, name, warmup, runs, unitCount, unitLabel, proxy, step }) {
  for (let w = 0; w < warmup; w += 1) {
    await step(-1 - w);
  }
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const before = proxy.snapshot();
    const t0 = performance.now();
    await step(i);
    const ms = performance.now() - t0;
    const after = proxy.snapshot();
    samples.push({
      ms,
      roundTrips: after.roundTrips - before.roundTrips,
      statements: after.statements - before.statements,
      parses: after.parses - before.parses,
      wireBytes: after.wireBytes - before.wireBytes,
    });
  }
  return summarizeSamples(id, name, unitCount, unitLabel, samples);
}

function formatSingleTable(results, baselineMap) {
  if (!baselineMap) {
    const header = [
      "| ID | Workload | p50 (ms) | p95 (ms) | Throughput | SQL RTTs | SQL Parses | Wire KiB |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ];
    for (const r of results) {
      header.push(
        `| ${r.id} | ${r.name} | ${r.p50Ms.toFixed(2)} | ${r.p95Ms.toFixed(2)} | ${r.itemsPerSec.toFixed(1)} ${r.unitLabel}/s | ${r.sqlRoundTrips} | ${r.sqlParses} | ${r.sqlWireKiB.toFixed(1)} |`,
      );
    }
    return header.join("\n");
  }

  const header = [
    "| ID | Workload | Base p50 (ms) | Now p50 (ms) | Speedup | Now p95 (ms) | Throughput | SQL RTTs (Base -> Now) |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const r of results) {
    const b = baselineMap.get(r.id);
    const speedup = b && r.p50Ms > 0 ? `${(b.p50Ms / r.p50Ms).toFixed(1)}x` : "n/a";
    const baseP50 = b ? b.p50Ms.toFixed(2) : "n/a";
    const rttCol = b ? `${b.sqlRoundTrips} -> ${r.sqlRoundTrips}` : `${r.sqlRoundTrips}`;
    header.push(
      `| ${r.id} | ${r.name} | ${baseP50} | ${r.p50Ms.toFixed(2)} | **${speedup}** | ${r.p95Ms.toFixed(2)} | ${r.itemsPerSec.toFixed(1)} ${r.unitLabel}/s | ${rttCol} |`,
    );
  }
  return header.join("\n");
}

function dbNameFromUrl(rawUrl) {
  if (!rawUrl) return "brainfs_bench";
  try {
    const parsed = new URL(rawUrl);
    const cleaned = parsed.pathname.replace(/^\/+/, "");
    return cleaned || "brainfs_bench";
  } catch {
    return "brainfs_bench";
  }
}

function resetPostgresSchema(containerNameOrId, dbUrl) {
  if (!containerNameOrId) return;
  const dbName = dbNameFromUrl(dbUrl);
  execFileSync(
    "docker",
    [
      "exec",
      containerNameOrId,
      "psql",
      "-U",
      "postgres",
      "-d",
      dbName,
      "-c",
      "DROP SCHEMA public CASCADE; CREATE SCHEMA public;",
    ],
    { stdio: "ignore" },
  );
}

// ---------------------------------------------------------------------------
// ID-keyed aggregation and regression gate (BFS-9 R5)
// ---------------------------------------------------------------------------

export const CORE_WORKLOAD_IDS = Object.freeze([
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
export const SEARCH_WORKLOAD_IDS = Object.freeze(["S1", "S2", "S3"]);
export const SEARCH_CEILING_IDS = Object.freeze(["S2", "S3"]);
export const SEARCH_CEILING_MS = 250;
// Decision D42: each core workload may also regress by 40 us per SQL round trip, the fixed
// cost of the per-RPC RLS guard. W1 (the read of one file) keeps the flat percentage only.
export const CORE_PER_ROUND_TRIP_MS = 0.04;
export const CORE_FLAT_IDS = Object.freeze(["W1"]);
// Decision Q5: with RLS on, every store call runs an app_* RPC (RLS check, SET ROLE,
// app.workspace_id) and a commit also runs SECURITY DEFINER blob helpers, measured at 50 to
// 240 us per read round trip and about 1 ms per commit. W2..W9 may regress by 250 us per SQL
// round trip, and by at least 1.5 ms; W1 keeps a flat 5%.
export const RLS_PER_ROUND_TRIP_MS = 0.25;
export const RLS_FLOOR_MS = 1.5;
export const RLS_FLAT_MAX_PCT = 5;

function isPositiveFinite(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function formatPct(pct) {
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

/**
 * Lists the ID problems of one round or one summary: every expected ID exactly once,
 * no unknown ID, and finite positive p50Ms / p95Ms on each sample.
 */
function validateResultSet(results, expectedIds, where) {
  const problems = [];
  if (!Array.isArray(results)) {
    return [`${where}: results is not an array`];
  }
  const seen = new Map();
  for (const item of results) {
    const id = item?.id;
    seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  for (const [id, n] of seen) {
    if (!expectedIds.includes(id)) problems.push(`${where}: unknown workload ${String(id)}`);
    else if (n > 1) problems.push(`${where}: duplicate workload ${id}`);
  }
  for (const id of expectedIds) {
    if (!seen.has(id)) problems.push(`${where}: missing workload ${id}`);
  }
  for (const item of results) {
    for (const metric of ["p50Ms", "p95Ms"]) {
      if (!isPositiveFinite(item?.[metric])) {
        problems.push(
          `${where}: invalid metric sample ${String(item?.id)} ${metric}=${String(item?.[metric])} (need a finite number > 0)`,
        );
      }
    }
  }
  return problems;
}

/**
 * Aggregates benchmark rounds by workload ID (never by array index): each metric is the
 * median of that ID's per-round values. Throws when any round has a missing, unknown, or
 * duplicate ID, or an invalid p50Ms / p95Ms sample.
 */
export function aggregateRuns(runs, opts = {}) {
  const expectedIds = opts.expectedIds ?? CORE_WORKLOAD_IDS;
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new Error("aggregateRuns needs at least one benchmark round");
  }
  const problems = runs.flatMap((run, r) =>
    validateResultSet(run?.results, expectedIds, `${opts.label ?? "round"} ${r + 1}`),
  );
  if (problems.length > 0) {
    throw new Error(`benchmark rounds are not comparable: ${problems.join("; ")}`);
  }
  const median = (values) =>
    percentile(
      [...values].sort((a, b) => a - b),
      50,
    );
  return expectedIds.map((id) => {
    const samples = runs.map((run) => run.results.find((x) => x.id === id));
    const first = samples[0];
    const medP50 = median(samples.map((x) => x.p50Ms));
    const pick = (key) => {
      const vals = samples.map((x) => x[key]).filter((v) => typeof v === "number");
      return vals.length > 0 ? median(vals) : undefined;
    };
    return {
      ...first,
      p50Ms: medP50,
      p95Ms: median(samples.map((x) => x.p95Ms)),
      opsPerSec: Number((1000 / medP50).toFixed(2)),
      itemsPerSec: Number((((first.unitCount ?? 1) * 1000) / medP50).toFixed(1)),
      sqlRoundTrips: pick("sqlRoundTrips"),
      sqlParses: pick("sqlParses"),
      sqlWireKiB: pick("sqlWireKiB"),
    };
  });
}

/**
 * Compares candidate medians with baseline medians by workload ID. Returns
 * `{ passed, failures, rows }`; every failure names its workload ID or the invalid input.
 *
 * `perRoundTripMs` (decision D42) adds a fixed allowance per SQL round trip: a workload
 * passes when it regresses at most max(maxRegressionPct of its base median,
 * perRoundTripMs x its baseline SQL round trips). The RLS guard costs a fixed 30-40 us on each RPC,
 * so a short read of many round trips can never fit a flat percentage. `floorMs` is the
 * smallest allowance of a workload outside `flatIds` (Q5). Workloads in `flatIds` keep a flat
 * percentage only: `flatMaxRegressionPct`, or `maxRegressionPct` when it is not set.
 */
export function evaluateRegressionGate(baselineAgg, candidateAgg, opts = {}) {
  const expectedIds = opts.expectedIds ?? CORE_WORKLOAD_IDS;
  const maxPct = opts.maxRegressionPct;
  const ceilingIds = opts.ceilingIds ?? [];
  const ceilingMs = opts.ceilingMs ?? Number.POSITIVE_INFINITY;
  const perRoundTripMs = opts.perRoundTripMs ?? 0;
  const floorMs = opts.floorMs ?? 0;
  const flatIds = opts.flatIds ?? [];
  const flatPct = opts.flatMaxRegressionPct ?? maxPct;
  const failures = [];
  if (!Number.isFinite(perRoundTripMs) || perRoundTripMs < 0) {
    failures.push(`invalid perRoundTripMs=${String(perRoundTripMs)} (need a finite number >= 0)`);
  }
  if (!Number.isFinite(floorMs) || floorMs < 0) {
    failures.push(`invalid floorMs=${String(floorMs)} (need a finite number >= 0)`);
  }
  for (const [name, pct] of [
    ["maxRegressionPct", maxPct],
    ["flatMaxRegressionPct", flatPct],
  ]) {
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0) {
      failures.push(`invalid threshold ${name}=${String(pct)} (need a finite number >= 0)`);
    }
  }
  failures.push(...validateResultSet(baselineAgg, expectedIds, "baseline"));
  failures.push(...validateResultSet(candidateAgg, expectedIds, "candidate"));
  // The allowance counts the baseline's round trips only: a candidate that adds round trips
  // must not buy itself a larger budget. A count that is present but not a non-negative
  // integer fails the gate; a missing count gives no allowance (fail closed).
  const allowanceIds =
    perRoundTripMs > 0 || floorMs > 0 ? expectedIds.filter((id) => !flatIds.includes(id)) : [];
  if (failures.length === 0) {
    for (const id of allowanceIds) {
      const count = baselineAgg.find((x) => x.id === id).sqlRoundTrips;
      if (count !== undefined && count !== null && !(Number.isInteger(count) && count >= 0)) {
        failures.push(
          `baseline: invalid sqlRoundTrips ${id}=${String(count)} (need an integer >= 0)`,
        );
      }
    }
  }
  if (failures.length > 0) {
    return { passed: false, failures, rows: [] };
  }
  const rows = expectedIds.map((id) => {
    const base = baselineAgg.find((x) => x.id === id);
    const cand = candidateAgg.find((x) => x.id === id);
    const deltaMs = cand.p50Ms - base.p50Ms;
    const deltaPct = (deltaMs / base.p50Ms) * 100;
    const hasAllowance = allowanceIds.includes(id);
    const roundTrips = hasAllowance ? (base.sqlRoundTrips ?? 0) : 0;
    const rttAllowanceMs = hasAllowance ? Math.max(perRoundTripMs * roundTrips, floorMs) : 0;
    const pct = flatIds.includes(id) ? flatPct : maxPct;
    // Compare at the reported 0.1% precision so +5.0% passes a 5% budget.
    const overPct = Math.round(deltaPct * 10) / 10 > pct;
    const regressed = overPct && deltaMs > rttAllowanceMs + 1e-9;
    const overCeiling = ceilingIds.includes(id) && cand.p50Ms > ceilingMs;
    if (regressed) {
      const floorNote = floorMs > 0 ? `, floor ${floorMs} ms` : "";
      const rttNote =
        rttAllowanceMs > 0
          ? ` and +${deltaMs.toFixed(3)} ms > ${rttAllowanceMs.toFixed(3)} ms (${roundTrips} round trips x ${perRoundTripMs} ms${floorNote})`
          : "";
      failures.push(
        `${id} regressed ${formatPct(deltaPct)} > ${formatPct(pct)}${rttNote} (${cand.p50Ms.toFixed(2)} ms vs ${base.p50Ms.toFixed(2)} ms)`,
      );
    }
    if (overCeiling) {
      failures.push(`${id} median ${cand.p50Ms.toFixed(2)} ms > ${ceilingMs} ms ceiling`);
    }
    return {
      id,
      baselineP50Ms: base.p50Ms,
      candidateP50Ms: cand.p50Ms,
      deltaPct: Number(deltaPct.toFixed(2)),
      allowedMs: Number(Math.max((pct / 100) * base.p50Ms, rttAllowanceMs).toFixed(3)),
      passed: !regressed && !overCeiling,
    };
  });
  return { passed: failures.length === 0, failures, rows };
}

export function gateOptionsFor(opts, maxRegressionPct) {
  return opts.searchBench
    ? {
        expectedIds: SEARCH_WORKLOAD_IDS,
        maxRegressionPct,
        ceilingIds: SEARCH_CEILING_IDS,
        ceilingMs: SEARCH_CEILING_MS,
      }
    : opts.withRls
      ? {
          expectedIds: CORE_WORKLOAD_IDS,
          maxRegressionPct,
          perRoundTripMs: RLS_PER_ROUND_TRIP_MS,
          floorMs: RLS_FLOOR_MS,
          flatIds: CORE_FLAT_IDS,
          flatMaxRegressionPct: RLS_FLAT_MAX_PCT,
        }
      : {
          expectedIds: CORE_WORKLOAD_IDS,
          maxRegressionPct,
          perRoundTripMs: CORE_PER_ROUND_TRIP_MS,
          flatIds: CORE_FLAT_IDS,
        };
}

function formatGateMd(gate, gateOpts) {
  const maxPct = gateOpts.maxRegressionPct;
  const perRoundTripMs = gateOpts.perRoundTripMs ?? 0;
  const floor = gateOpts.floorMs > 0 ? `, ${gateOpts.floorMs} ms` : "";
  const flat =
    gateOpts.flatMaxRegressionPct !== undefined
      ? `; ${gateOpts.flatIds.join(", ")} ${formatPct(gateOpts.flatMaxRegressionPct)}`
      : "";
  const budget =
    perRoundTripMs > 0
      ? `budget max(${formatPct(maxPct)}, ${perRoundTripMs * 1000} us x SQL round trips${floor})${flat}`
      : `budget ${formatPct(maxPct)}`;
  const head = `- Regression gate (${gate.passed ? "PASS" : "FAIL"}, ${budget})`;
  const lines = gate.rows.map(
    (r) =>
      `  - ${r.id}: ${r.baselineP50Ms.toFixed(2)} ms -> ${r.candidateP50Ms.toFixed(2)} ms (${formatPct(r.deltaPct)}, allowed +${r.allowedMs.toFixed(3)} ms)${r.passed ? "" : " FAIL"}`,
  );
  const fails = gate.failures.map((f) => `  - ${f}`);
  return `${[head, ...lines, ...(gate.passed ? [] : fails)].join("\n")}\n\n`;
}

/** Applies --assert-max-regression-pct to a single run compared with --compare. */
function assertCompareGate(opts, results, baseList) {
  if (opts.assertMaxRegressionPct === null) return;
  const gateOpts = gateOptionsFor(opts, opts.assertMaxRegressionPct);
  const gate = evaluateRegressionGate(baseList, results, gateOpts);
  process.stdout.write(`\n${formatGateMd(gate, gateOpts)}`);
  if (!gate.passed) {
    throw new Error(`Regression gate failed: ${gate.failures.join("; ")}`);
  }
}

async function runAlternatingAb(opts) {
  let tempWorktreeDir = "";
  let baselineRoot = opts.abBaselineRoot;
  const removeWorktree = () => {
    if (!tempWorktreeDir) return;
    try {
      execFileSync("git", ["worktree", "remove", "--force", tempWorktreeDir], {
        cwd: opts.repoRoot,
        stdio: "ignore",
      });
    } catch {
      // best-effort worktree teardown
    }
  };
  const onSigIntWt = () => {
    removeWorktree();
    process.exit(130);
  };
  const onSigTermWt = () => {
    removeWorktree();
    process.exit(143);
  };

  let cleanupEphemeral = null;
  try {
    if (!baselineRoot) {
      tempWorktreeDir = path.join(opts.repoRoot, ".context", "bench", `ab-worktree-${process.pid}`);
      mkdirSync(path.dirname(tempWorktreeDir), { recursive: true });
      process.once("SIGINT", onSigIntWt);
      process.once("SIGTERM", onSigTermWt);
      execFileSync("git", ["worktree", "add", "--detach", tempWorktreeDir, opts.abRef], {
        cwd: opts.repoRoot,
        stdio: "inherit",
      });
      execFileSync(
        "ln",
        [
          "-s",
          path.join(opts.repoRoot, "node_modules"),
          path.join(tempWorktreeDir, "node_modules"),
        ],
        { stdio: "ignore" },
      );
      baselineRoot = tempWorktreeDir;
    }

    if (
      !opts.skipBuild ||
      !existsSync(path.join(baselineRoot, "packages", "brainfs", "brainfs.node"))
    ) {
      buildReleaseAddon(
        baselineRoot,
        path.join(opts.repoRoot, ".context", "bench", "target-baseline"),
      );
    }
    if (
      !opts.skipBuild ||
      !existsSync(path.join(opts.repoRoot, "packages", "brainfs", "brainfs.node"))
    ) {
      buildReleaseAddon(opts.repoRoot);
    }

    let dbUrl = opts.dbUrl;
    let containerRef = opts.pgContainer;
    if (!dbUrl) {
      const ephemeral = await startEphemeralPostgres();
      cleanupEphemeral = ephemeral.cleanup;
      dbUrl = ephemeral.dbUrl;
      containerRef = ephemeral.cid;
    }

    const baseRuns = [];
    const optRuns = [];
    const tmpDir = path.join(opts.repoRoot, ".context", "bench", "ab-tmp");
    mkdirSync(tmpDir, { recursive: true });

    for (let r = 0; r < opts.abRounds; r += 1) {
      const baseJsonPath = path.join(tmpDir, `base-${r}.json`);
      const optJsonPath = path.join(tmpDir, `opt-${r}.json`);

      const runChild = (targetRoot, outPath, lbl, isOptimized) => {
        resetPostgresSchema(containerRef, dbUrl);
        const childArgs = [
          SELF_PATH,
          "--skip-build",
          "--quiet",
          "--repo-root",
          targetRoot,
          "--db-url",
          dbUrl,
          "--tree-files",
          String(opts.treeFiles),
          "--scale",
          String(opts.scale),
          "--label",
          lbl,
          "--json-out",
          outPath,
        ];
        if (containerRef) {
          childArgs.push("--pg-container", containerRef);
        }
        if (opts.searchBench) {
          childArgs.push(
            "--search-bench",
            "--search-chunks",
            String(opts.searchChunks),
            "--search-runs",
            String(opts.searchRuns),
          );
          if (isOptimized) {
            childArgs.push("--expect-scoped-hits");
          }
        }
        if (isOptimized && opts.withRls) {
          childArgs.push("--with-rls");
        }
        execFileSync(process.execPath, childArgs, { cwd: targetRoot, stdio: "inherit" });
        return JSON.parse(readFileSync(outPath, "utf8"));
      };

      // Alternate order across rounds (A->B then B->A) to cancel cache/thermal drift
      if (r % 2 === 0) {
        baseRuns.push(runChild(baselineRoot, baseJsonPath, `baseline-r${r + 1}`, false));
        optRuns.push(runChild(opts.repoRoot, optJsonPath, `optimized-r${r + 1}`, true));
      } else {
        optRuns.push(runChild(opts.repoRoot, optJsonPath, `optimized-r${r + 1}`, true));
        baseRuns.push(runChild(baselineRoot, baseJsonPath, `baseline-r${r + 1}`, false));
      }
    }

    const expectedIds = opts.searchBench ? SEARCH_WORKLOAD_IDS : CORE_WORKLOAD_IDS;
    const baseAgg = aggregateRuns(baseRuns, { expectedIds, label: "baseline round" });
    const optAgg = aggregateRuns(optRuns, { expectedIds, label: "candidate round" });
    const baseMap = new Map(baseAgg.map((r) => [r.id, r]));
    const table = formatSingleTable(optAgg, baseMap);

    const seedBaseMs = percentile(
      baseRuns.map((x) => x.seedTreeMs).sort((a, b) => a - b),
      50,
    );
    const seedOptMs = percentile(
      optRuns.map((x) => x.seedTreeMs).sort((a, b) => a - b),
      50,
    );

    const summaryTitle = opts.searchBench
      ? `### Same-Window Search Speed Gate (${opts.searchChunks.toLocaleString()}-Chunk Workspace, ${opts.abRounds} Alternating Rounds x ${opts.searchRuns} Searches)`
      : `### Same-Window Alternating A/B Benchmark (${opts.treeFiles.toLocaleString()}-File Monorepo, ${opts.abRounds} Alternating Rounds)`;
    const seedLabel = opts.searchBench
      ? `${opts.searchChunks.toLocaleString()} indexed chunks`
      : `${opts.treeFiles.toLocaleString()} files`;

    // Search mode always gates (default budget +10%); core mode gates when asked. BFS-9 K3
    // applies the regression budget to each of S1, S2 and S3, plus the 250 ms ceiling on S2
    // and S3; the gate before BFS-9 checked the S1 delta and the two ceilings only.
    const gatePct = opts.assertMaxRegressionPct ?? (opts.searchBench ? 10 : null);
    let gateMd = "";
    let gateError = null;
    let gate = null;
    if (gatePct !== null) {
      const gateOpts = gateOptionsFor(opts, gatePct);
      gate = evaluateRegressionGate(baseAgg, optAgg, gateOpts);
      gateMd = formatGateMd(gate, gateOpts);
      if (!gate.passed) {
        gateError = new Error(`Regression gate failed: ${gate.failures.join("; ")}`);
      }
    }

    const summaryMd =
      `${summaryTitle}\n\n` +
      `- Seed ${seedLabel}: **${seedBaseMs.toFixed(1)} ms -> ${seedOptMs.toFixed(1)} ms (${(seedBaseMs / seedOptMs).toFixed(1)}x)**\n` +
      (gateMd ? gateMd : "\n") +
      `${table}\n`;

    process.stdout.write(`\n${summaryMd}\n`);

    const combined = {
      mode: "ab",
      treeFiles: opts.treeFiles,
      abRounds: opts.abRounds,
      withRls: opts.withRls,
      gate,
      timestamp: new Date().toISOString(),
      seedBaseMs,
      seedOptMs,
      // BFS-15 AC20: the pins each run of this tree held while it timed commits.
      optimizedPinsSeeded: optRuns.map((x) => x.pinsSeeded ?? 0),
      baseline: baseAgg,
      optimized: optAgg,
    };
    if (opts.jsonOut) {
      mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
      writeFileSync(opts.jsonOut, `${JSON.stringify(combined, null, 2)}\n`, "utf8");
    }
    if (opts.mdOut) {
      mkdirSync(path.dirname(opts.mdOut), { recursive: true });
      writeFileSync(opts.mdOut, summaryMd, "utf8");
    }

    // BFS-15 AC20: the median 100-file commit (W1) of this tree is at most 105% of the
    // baseline median. A slower tree fails the run.
    const w1Base = baseMap.get("W1");
    const w1Opt = optAgg.find((r) => r.id === "W1");
    if (w1Base && w1Opt) {
      const ratio = w1Opt.p50Ms / w1Base.p50Ms;
      const verdict = ratio <= W1_MAX_RATIO ? "PASS" : "FAIL";
      process.stdout.write(
        `W1 commit median: ${w1Base.p50Ms.toFixed(2)} ms baseline -> ${w1Opt.p50Ms.toFixed(2)} ms (${(ratio * 100).toFixed(1)}% of baseline, limit ${(W1_MAX_RATIO * 100).toFixed(0)}%): ${verdict}\n`,
      );
      if (verdict === "FAIL") process.exitCode = 1;
    }
    if (gateError) {
      throw gateError;
    }
  } finally {
    if (cleanupEphemeral) {
      cleanupEphemeral();
    }
    process.removeListener("SIGINT", onSigIntWt);
    process.removeListener("SIGTERM", onSigTermWt);
    removeWorktree();
  }
}

async function runMultiScale(opts) {
  if (!opts.skipBuild) {
    buildReleaseAddon(opts.repoRoot);
  }

  let cleanupEphemeral = null;
  let dbUrl = opts.dbUrl;
  let containerRef = opts.pgContainer;
  if (!dbUrl) {
    const ephemeral = await startEphemeralPostgres();
    cleanupEphemeral = ephemeral.cleanup;
    dbUrl = ephemeral.dbUrl;
    containerRef = ephemeral.cid;
  }

  try {
    const tmpDir = path.join(opts.repoRoot, ".context", "bench", "scale-tmp");
    mkdirSync(tmpDir, { recursive: true });
    const scalePayloads = [];

    for (const fileCount of opts.scaleList) {
      resetPostgresSchema(containerRef, dbUrl);
      const outPath = path.join(tmpDir, `scale-${fileCount}.json`);
      execFileSync(process.execPath, multiScaleChildArgs(opts, dbUrl, fileCount, outPath), {
        cwd: opts.repoRoot,
        stdio: "inherit",
      });
      scalePayloads.push(JSON.parse(readFileSync(outPath, "utf8")));
    }

    const cols = scalePayloads.map((p) => `${p.treeFiles.toLocaleString()} Files`);
    const seedRows = scalePayloads.map((p) => {
      const rate = ((p.treeFiles * 1000) / Math.max(1, p.seedTreeMs)).toFixed(0);
      return `- **${p.treeFiles.toLocaleString()} files**: seeded in **${p.seedTreeMs.toFixed(1)} ms** (**${Number(rate).toLocaleString()} files/s**)`;
    });

    const first = scalePayloads[0];
    const last = scalePayloads[scalePayloads.length - 1];
    const headerCells = [
      "ID",
      "Workload",
      ...cols.map((c) => `${c} p50 (ms)`),
      `${last.treeFiles.toLocaleString()} SQL RTTs`,
      `${last.treeFiles / first.treeFiles}x Tree Drift`,
    ];
    const alignCells = ["---", "---", ...cols.map(() => "---:"), "---:", "---:"];

    const buildScaleLines = (selector) => {
      const refList = selector(first) ?? [];
      const lines = [`| ${headerCells.join(" | ")} |`, `| ${alignCells.join(" | ")} |`];
      for (let idx = 0; idx < refList.length; idx += 1) {
        const id = refList[idx].id;
        const cleanName = refList[idx].name.replace(/\s*\(\d[\d,]* files\)$/, "");
        const p50Cells = scalePayloads.map((p) => {
          const item = (selector(p) ?? []).find((x) => x.id === id);
          return item ? item.p50Ms.toFixed(2) : "n/a";
        });
        const firstItem = (selector(first) ?? []).find((x) => x.id === id);
        const lastItem = (selector(last) ?? []).find((x) => x.id === id);
        const ratio =
          firstItem && lastItem && firstItem.p50Ms > 0
            ? `${(lastItem.p50Ms / firstItem.p50Ms).toFixed(2)}x`
            : "n/a";
        const lastRtts = lastItem ? String(lastItem.sqlRoundTrips) : "n/a";
        lines.push(`| ${id} | ${cleanName} | ${p50Cells.join(" | ")} | ${lastRtts} | ${ratio} |`);
      }
      return lines.join("\n");
    };

    const coreTable = buildScaleLines((p) => p.results);
    const batchTable =
      (first.batchResults ?? []).length > 0 ? buildScaleLines((p) => p.batchResults) : "";

    const summaryMd =
      `### BrainFS Multi-Scale Large-Filesystem Benchmark (${opts.scaleList.map((n) => n.toLocaleString()).join(" -> ")} Files)\n\n` +
      `${seedRows.join("\n")}\n\n` +
      `#### Core End-to-End Workloads Across Filesystem Sizes\n\n` +
      `${coreTable}\n` +
      (batchTable
        ? `\n#### Batch SDK & B-Tree Skip-Scan Workloads Across Filesystem Sizes\n\n${batchTable}\n`
        : "");

    process.stdout.write(`\n${summaryMd}\n`);

    const combined = {
      mode: "scale",
      scaleList: opts.scaleList,
      timestamp: new Date().toISOString(),
      runs: scalePayloads,
    };
    if (opts.jsonOut) {
      mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
      writeFileSync(opts.jsonOut, `${JSON.stringify(combined, null, 2)}\n`, "utf8");
    }
    if (opts.mdOut) {
      mkdirSync(path.dirname(opts.mdOut), { recursive: true });
      writeFileSync(opts.mdOut, summaryMd, "utf8");
    }
  } finally {
    if (cleanupEphemeral) {
      cleanupEphemeral();
    }
  }
}

function analyzeSearchTables(containerNameOrId, dbUrl) {
  const sql = "ANALYZE fs_files, fs_chunks;";
  if (containerNameOrId) {
    const dbName = dbNameFromUrl(dbUrl);
    execFileSync(
      "docker",
      ["exec", containerNameOrId, "psql", "-U", "postgres", "-d", dbName, "-c", sql],
      {
        stdio: "ignore",
      },
    );
    return;
  }
  execFileSync("psql", [dbUrl, "-c", sql], { stdio: "ignore" });
}

function makeAngleEmbedding1536(theta) {
  const out = new Array(1536).fill(0);
  out[0] = Math.cos(theta);
  out[1] = Math.sin(theta);
  return out;
}

async function runSearchOnlyBench(opts) {
  if (!opts.skipBuild) {
    buildReleaseAddon(opts.repoRoot);
  }

  let cleanupEphemeral = null;
  let rawDbUrl = opts.dbUrl;
  let containerRef = opts.pgContainer;
  if (!rawDbUrl) {
    const ephemeral = await startEphemeralPostgres();
    cleanupEphemeral = ephemeral.cleanup;
    rawDbUrl = ephemeral.dbUrl;
    containerRef = ephemeral.cid;
  }

  const parsedDb = new URL(rawDbUrl);
  const proxy = await startPgWireCounterProxy(parsedDb.hostname, Number(parsedDb.port || 5432));
  const proxiedUrlObj = new URL(rawDbUrl);
  proxiedUrlObj.hostname = "127.0.0.1";
  proxiedUrlObj.port = String(proxy.proxyPort);
  proxiedUrlObj.searchParams.set("sslmode", "disable");
  const benchDbUrl = proxiedUrlObj.toString();

  const sdkUrl = pathToFileURL(
    path.join(opts.repoRoot, "packages", "brainfs", "dist", "index.js"),
  ).href;
  const { BrainFs } = await import(sdkUrl);

  const runId = randomUUID().slice(0, 8);
  const totalChunks = opts.searchChunks;
  const rootCount = 250;
  const queryEmb = makeAngleEmbedding1536(0);

  try {
    const ws = `kernos-search-bench-${runId}`;
    const writer = await BrainFs.open({
      workspaceId: ws,
      databaseUrl: benchDbUrl,
      migrate: true,
      withSearch: true,
      withRls: opts.withRls,
    });

    const seedStart = performance.now();
    const writeBatchSize = 2500;
    for (let start = 0; start < totalChunks; start += writeBatchSize) {
      const end = Math.min(totalChunks, start + writeBatchSize);
      const turn = writer.beginTurn({
        sessionId: "seed-search-bench",
        turnId: `seed-batch-${start}`,
      });
      const items = [];
      for (let idx = start; idx < end; idx += 1) {
        const rIdx = idx % rootCount;
        const rootPad = String(rIdx).padStart(3, "0");
        const docPad = String(Math.floor(idx / rootCount)).padStart(3, "0");
        const content =
          rIdx < 50
            ? `invoice invoice invoice invoice invoice priority chunk ${idx}\n`
            : `invoice scoped chunk ${idx}\n`;
        items.push({
          path: `/projects/p${rootPad}/doc-${docPad}.md`,
          content,
        });
      }
      if (typeof turn.writeFiles === "function") {
        await turn.writeFiles(items);
      } else {
        for (const item of items) {
          await turn.writeFile(item.path, item.content);
        }
      }
      await turn.commit(`seed search batch ${start}`);
    }

    const indexConcurrency = 12;
    for (let start = 0; start < totalChunks; start += indexConcurrency) {
      const end = Math.min(totalChunks, start + indexConcurrency);
      const tasks = [];
      for (let idx = start; idx < end; idx += 1) {
        const rIdx = idx % rootCount;
        const rootPad = String(rIdx).padStart(3, "0");
        const docPad = String(Math.floor(idx / rootCount)).padStart(3, "0");
        const theta = rIdx < 50 ? 0.01 + (idx % 500) * 0.00015 : 0.25 + (idx % 1000) * 0.0004;
        tasks.push(
          writer.indexFile(`/projects/p${rootPad}/doc-${docPad}.md`, {
            embedding: makeAngleEmbedding1536(theta),
          }),
        );
      }
      await Promise.all(tasks);
    }

    analyzeSearchTables(containerRef, rawDbUrl);
    const seedTreeMs = Number((performance.now() - seedStart).toFixed(2));

    const fsUnscoped = await BrainFs.open({
      workspaceId: ws,
      databaseUrl: benchDbUrl,
      withSearch: true,
    });
    const fsOneRoot = await BrainFs.open({
      workspaceId: ws,
      databaseUrl: benchDbUrl,
      withSearch: true,
      readRoots: ["/projects/p200"],
    });
    const roots200 = Array.from(
      { length: 200 },
      (_, i) => `/projects/p${String(i + 50).padStart(3, "0")}`,
    );
    const fs200Roots = await BrainFs.open({
      workspaceId: ws,
      databaseUrl: benchDbUrl,
      withSearch: true,
      readRoots: roots200,
    });

    const results = [];
    results.push(
      await runBenchWorkload({
        id: "S1",
        name: `Unscoped Hybrid Search (${totalChunks.toLocaleString()} chunks)`,
        warmup: 2,
        runs: opts.searchRuns,
        unitCount: 1,
        unitLabel: "searches",
        proxy,
        step: async () => {
          const hits = await fsUnscoped.search("invoice", { embedding: queryEmb, limit: 10 });
          if (hits.length !== 10) {
            throw new Error(`S1 expected 10 unscoped hits, got ${hits.length}`);
          }
        },
      }),
    );

    results.push(
      await runBenchWorkload({
        id: "S2",
        name: `Scoped Hybrid Search 1 Root (${totalChunks.toLocaleString()} chunks)`,
        warmup: 2,
        runs: opts.searchRuns,
        unitCount: 1,
        unitLabel: "searches",
        proxy,
        step: async () => {
          const hits = await fsOneRoot.search("invoice", { embedding: queryEmb, limit: 10 });
          if (opts.expectScopedHits && hits.length !== 10) {
            throw new Error(`S2 expected 10 scoped hits on /projects/p200, got ${hits.length}`);
          }
        },
      }),
    );

    results.push(
      await runBenchWorkload({
        id: "S3",
        name: `Scoped Hybrid Search 200 Roots (${totalChunks.toLocaleString()} chunks)`,
        warmup: 2,
        runs: opts.searchRuns,
        unitCount: 1,
        unitLabel: "searches",
        proxy,
        step: async () => {
          const hits = await fs200Roots.search("invoice", { embedding: queryEmb, limit: 10 });
          if (opts.expectScopedHits && hits.length !== 10) {
            throw new Error(`S3 expected 10 scoped hits across 200 roots, got ${hits.length}`);
          }
        },
      }),
    );

    let baselineMap = null;
    if (opts.compareJson) {
      const parsed = JSON.parse(readFileSync(opts.compareJson, "utf8"));
      const baseList = parsed.results ?? parsed.baseline ?? [];
      baselineMap = new Map(baseList.map((r) => [r.id, r]));
      assertCompareGate(opts, results, baseList);
    }

    const tableMd = formatSingleTable(results, baselineMap);
    const fullMd =
      `### BrainFS Search-Only Benchmark: ${opts.label} (${totalChunks.toLocaleString()} Indexed Chunks)\n\n` +
      `- Seed & ANALYZE ${totalChunks.toLocaleString()} chunks: **${seedTreeMs.toFixed(1)} ms**\n\n` +
      `${tableMd}\n`;

    if (!opts.quiet) {
      process.stdout.write(`\n${fullMd}\n`);
    }

    const payload = {
      mode: "search-bench",
      label: opts.label,
      repoRoot: opts.repoRoot,
      treeFiles: totalChunks,
      searchChunks: totalChunks,
      seedTreeMs,
      timestamp: new Date().toISOString(),
      results,
      batchResults: [],
    };
    if (opts.jsonOut) {
      mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
      writeFileSync(opts.jsonOut, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    }
    if (opts.mdOut) {
      mkdirSync(path.dirname(opts.mdOut), { recursive: true });
      writeFileSync(opts.mdOut, fullMd, "utf8");
    }
  } finally {
    await proxy.close();
    if (cleanupEphemeral) {
      cleanupEphemeral();
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    return;
  }
  checkGateArgs(opts);
  if (opts.abMode) {
    await runAlternatingAb(opts);
    return;
  }
  if (opts.searchBench) {
    await runSearchOnlyBench(opts);
    return;
  }
  if (opts.scaleList.length > 0) {
    await runMultiScale(opts);
    return;
  }

  if (!opts.skipBuild) {
    buildReleaseAddon(opts.repoRoot);
  }

  let cleanupEphemeral = null;
  let rawDbUrl = opts.dbUrl;
  if (!rawDbUrl) {
    const ephemeral = await startEphemeralPostgres();
    cleanupEphemeral = ephemeral.cleanup;
    rawDbUrl = ephemeral.dbUrl;
  } else if (opts.pgContainer) {
    resetPostgresSchema(opts.pgContainer, rawDbUrl);
  }

  const parsedDb = new URL(rawDbUrl);
  const proxy = await startPgWireCounterProxy(parsedDb.hostname, Number(parsedDb.port || 5432));
  const proxiedUrlObj = new URL(rawDbUrl);
  proxiedUrlObj.hostname = "127.0.0.1";
  proxiedUrlObj.port = String(proxy.proxyPort);
  proxiedUrlObj.searchParams.set("sslmode", "disable");
  const benchDbUrl = proxiedUrlObj.toString();

  const sdkUrl = pathToFileURL(
    path.join(opts.repoRoot, "packages", "brainfs", "dist", "index.js"),
  ).href;
  const gwUrl = pathToFileURL(
    path.join(opts.repoRoot, "packages", "brainfs", "dist", "gateway", "index.js"),
  ).href;
  const { BrainFs } = await import(sdkUrl);
  const { createGatewayHandler } = await import(gwUrl);

  const runId = randomUUID().slice(0, 8);
  const scaleRuns = (n) => Math.max(3, Math.round(n * opts.scale));
  const results = [];

  try {
    // -------------------------------------------------------------------------
    // Seed realistic multi-thousand-file monorepo workspace (default 5,000 files)
    // -------------------------------------------------------------------------
    const wsMain = `bench-monorepo-${runId}`;
    const fsMain = await BrainFs.open({
      workspaceId: wsMain,
      databaseUrl: benchDbUrl,
      migrate: true,
      withSearch: true,
      withRls: opts.withRls,
    });
    const pinsSeeded = await seedBenchPins(rawDbUrl, runId);

    const moduleCount = opts.treeFiles - 1;
    const seededShas = new Array(moduleCount);
    const seedWorkers = opts.treeFiles >= 15000 ? 16 : 10;
    const chunkSize = Math.ceil(moduleCount / seedWorkers);

    const seedStart = performance.now();
    await Promise.all(
      Array.from({ length: seedWorkers }, async (_, workerIdx) => {
        const start = workerIdx * chunkSize;
        const end = Math.min(moduleCount, start + chunkSize);
        if (start >= end) return;
        const t = fsMain.beginTurn({
          sessionId: `seed-w${workerIdx}`,
          turnId: `seed-batch-${workerIdx}`,
        });
        for (let i = start; i < end; i += 1) {
          const content = makeTsFileContent(i, "seed-v0", opts.treeFiles);
          seededShas[i] = sha256Hex(content);
          await t.writeFile(monorepoPathForIndex(i, opts.treeFiles), content);
        }
        if (workerIdx === 0) {
          const pkgJson = JSON.stringify(
            {
              name: "monorepo-bench",
              private: true,
              version: "1.0.0",
              workspaces: ["packages/*"],
              fileCount: opts.treeFiles,
            },
            null,
            2,
          );
          await t.writeFile("package.json", `${pkgJson}\n`);
        }
        await t.commit(`seed monorepo slice ${workerIdx}`);
      }),
    );
    const seedTreeMs = Number((performance.now() - seedStart).toFixed(2));
    const statAfterSeed = await fsMain.stat();
    let mainHeadCommitId = statAfterSeed.headCommitId;

    // -------------------------------------------------------------------------
    // W1: 100-file turn write + atomic commit INSIDE the monorepo
    // -------------------------------------------------------------------------
    let w1Seq = 0;
    results.push(
      await runBenchWorkload({
        id: "W1",
        name: `100-File Turn Write + Commit (${opts.treeFiles} files)`,
        warmup: 2,
        runs: scaleRuns(10),
        unitCount: 100,
        unitLabel: "files",
        proxy,
        step: async () => {
          w1Seq += 1;
          const turn = fsMain.beginTurn({ sessionId: "agent-w1", turnId: `w1-turn-${w1Seq}` });
          // Update 50 existing files scattered across packages
          for (let i = 0; i < 50; i += 1) {
            const targetIdx = (100 + i * 17) % moduleCount;
            await turn.writeFile(
              monorepoPathForIndex(targetIdx, opts.treeFiles),
              makeTsFileContent(targetIdx, `w1-${w1Seq}`, opts.treeFiles),
            );
          }
          // Create 50 new files under apps/web/src/generated/
          for (let i = 0; i < 50; i += 1) {
            await turn.writeFile(
              `apps/web/src/generated/run_${w1Seq}/view_${String(i).padStart(3, "0")}.tsx`,
              makeTsFileContent(10000 + i, `w1-${w1Seq}`, opts.treeFiles),
            );
          }
          const out = await turn.commit(`w1 commit ${w1Seq}`);
          if (!(out.commitId > 0) || out.idempotent) {
            throw new Error(`W1 unexpected commit outcome: ${JSON.stringify(out)}`);
          }
          mainHeadCommitId = out.headCommitId;
        },
      }),
    );

    // -------------------------------------------------------------------------
    // W2: Single-file read + edit + CAS commit INSIDE the monorepo
    // -------------------------------------------------------------------------
    let w2Seq = 0;
    let prevRev = "seed-v0";
    const w2TargetPath = monorepoPathForIndex(0, opts.treeFiles);
    results.push(
      await runBenchWorkload({
        id: "W2",
        name: `Single-File Read + Edit + CAS (${opts.treeFiles} files)`,
        warmup: 4,
        runs: scaleRuns(20),
        unitCount: 1,
        unitLabel: "turns",
        proxy,
        step: async () => {
          w2Seq += 1;
          const nextRev = `edit-v${w2Seq}`;
          const turn = fsMain.beginTurn({ sessionId: "editor", turnId: `w2-turn-${w2Seq}` });
          const raw = await turn.readFile(w2TargetPath);
          if (!raw.toString("utf8").includes(prevRev)) {
            throw new Error(`W2 expected ${prevRev}`);
          }
          await turn.editFile(
            w2TargetPath,
            `export const MODULE_REVISION = "${prevRev}";`,
            `export const MODULE_REVISION = "${nextRev}";`,
          );
          const out = await turn.commit(`w2 edit ${w2Seq}`);
          if (!(out.commitId > 0) || out.idempotent) {
            throw new Error("W2 commit failed");
          }
          prevRev = nextRev;
          mainHeadCommitId = out.headCommitId;
        },
      }),
    );

    // -------------------------------------------------------------------------
    // W3: 100-file point-read burst across the 5,000-file monorepo
    // -------------------------------------------------------------------------
    results.push(
      await runBenchWorkload({
        id: "W3",
        name: `100-File Point Read Burst (${opts.treeFiles} files)`,
        warmup: 2,
        runs: scaleRuns(12),
        unitCount: 100,
        unitLabel: "reads",
        proxy,
        step: async (iter) => {
          const baseIdx = ((iter + 10) * 37) % Math.max(1, moduleCount - 120);
          for (let i = 0; i < 100; i += 1) {
            const buf = await fsMain.readFile(monorepoPathForIndex(baseIdx + i, opts.treeFiles));
            if (buf.length < 400) {
              throw new Error(`W3 short read: ${buf.length}`);
            }
          }
        },
      }),
    );

    // -------------------------------------------------------------------------
    // W4: 25x Subtree Prefix Listing (`listFiles("packages/pkg_XX/src")`)
    // -------------------------------------------------------------------------
    results.push(
      await runBenchWorkload({
        id: "W4",
        name: `25x Subtree listFiles (${opts.treeFiles} files)`,
        warmup: 2,
        runs: scaleRuns(12),
        unitCount: 25,
        unitLabel: "lists",
        proxy,
        step: async () => {
          for (let p = 0; p < 25; p += 1) {
            const pkgDir = `packages/pkg_${String(p).padStart(2, "0")}/src`;
            const entries = await fsMain.listFiles(pkgDir);
            if (entries.length === 0) {
              throw new Error(`W4 expected files in ${pkgDir}`);
            }
          }
        },
      }),
    );

    // -------------------------------------------------------------------------
    // W5: VirtualShell 10-Command Agent Turn on monorepo
    // -------------------------------------------------------------------------
    let w5Seq = 0;
    const p1 = monorepoPathForIndex(5, opts.treeFiles);
    const p2 = monorepoPathForIndex(30, opts.treeFiles);
    const p3 = monorepoPathForIndex(55, opts.treeFiles);
    results.push(
      await runBenchWorkload({
        id: "W5",
        name: `VirtualShell 10-Cmd Turn (${opts.treeFiles} files)`,
        warmup: 2,
        runs: scaleRuns(8),
        unitCount: 10,
        unitLabel: "cmds",
        proxy,
        step: async () => {
          w5Seq += 1;
          const turn = fsMain.beginTurn({ sessionId: "shell-agent", turnId: `w5-turn-${w5Seq}` });
          const cmds = [
            "ls packages/pkg_05/src/components | head -n 10",
            `cat ${p1} | wc -l`,
            `rg -c "export const MODULE_INDEX" ${p1} ${p2} ${p3}`,
            'jq -r ".name" package.json',
            `mkdir -p dist/out_${w5Seq} && for n in 1 2 3 4 5; do echo "gen-${w5Seq}-$n" > "dist/out_${w5Seq}/f_$n.txt"; done`,
            `cat dist/out_${w5Seq}/f_1.txt dist/out_${w5Seq}/f_5.txt`,
            `sed 's/gen-/built-/g' dist/out_${w5Seq}/f_2.txt > dist/out_${w5Seq}/f_2b.txt`,
            `ls dist/out_${w5Seq} | wc -l`,
            `head -n 3 ${p2}`,
            `rm dist/out_${w5Seq}/f_5.txt && test ! -f dist/out_${w5Seq}/f_5.txt`,
          ];
          for (const cmd of cmds) {
            const res = await turn.exec(cmd);
            if (res.exitCode !== 0) {
              throw new Error(`W5 command failed (${cmd}): ${res.stderr}`);
            }
          }
          const out = await turn.commit(`w5 shell ${w5Seq}`);
          if (!(out.commitId > 0) || out.idempotent) {
            throw new Error("W5 shell commit failed");
          }
          mainHeadCommitId = out.headCommitId;
        },
      }),
    );

    // -------------------------------------------------------------------------
    // W6: Hybrid Search Index (100 Chunks + 1536-d Vector) + 5 RRF Queries
    // -------------------------------------------------------------------------
    // Seed 30 multi-chunk background docs in the same monorepo (~600 chunks in fs_chunks)
    const bgTurn = fsMain.beginTurn({ sessionId: "seed-search", turnId: "w6-bg-seed" });
    for (let d = 0; d < 30; d += 1) {
      await bgTurn.writeFile(
        `docs/adr/adr_${String(d).padStart(2, "0")}.md`,
        `# Architecture Decision ${d}\nContent-addressed workspace storage, advisory lock serialization, and pgvector HNSW retrieval notes (${d}).\n\n`.repeat(
          80,
        ),
      );
    }
    const bgOut = await bgTurn.commit("seed 30 ADR docs");
    mainHeadCommitId = bgOut.headCommitId;
    for (let d = 0; d < 30; d += 1) {
      await fsMain.indexFile(`docs/adr/adr_${String(d).padStart(2, "0")}.md`, {
        embedding: makeEmbedding1536(d + 200),
      });
    }

    const targetEmb = makeEmbedding1536(42);
    let w6Seq = 0;
    results.push(
      await runBenchWorkload({
        id: "W6",
        name: "Hybrid Search Index (100 Chunks) + 5 Queries",
        warmup: 2,
        runs: scaleRuns(8),
        unitCount: 105,
        unitLabel: "ops",
        proxy,
        step: async () => {
          w6Seq += 1;
          const uniqueTerm = `quantumcasanchor${w6Seq}`;
          const sections = [];
          for (let c = 0; c < 100; c += 1) {
            sections.push(
              `## Section ${c} (${uniqueTerm})\n` +
                `Deterministic workspace snapshot isolation over PostgreSQL with content-addressed SHA-256 storage chunk ${c} rev ${w6Seq}. ` +
                `Hybrid reciprocal rank fusion combines tsvector lexical ranking with pgvector HNSW cosine distance for chunk ${c}. ` +
                `Turn overlay buffering, advisory locking, and streaming byte-range hydration notes (${c}) ` +
                `with extra padding to produce ~100 distinct chunks across this specification document.\n\n` +
                `${"Specification detail line with storage and mount invariants for large monorepo trees. ".repeat(10)}\n\n`,
            );
          }
          const bigDoc = sections.join("");
          const t = fsMain.beginTurn({ sessionId: "indexer", turnId: `w6-turn-${w6Seq}` });
          await t.writeFile("docs/target_spec.md", bigDoc);
          const out = await t.commit(`w6 doc ${w6Seq}`);
          mainHeadCommitId = out.headCommitId;

          await fsMain.indexFile("docs/target_spec.md", { embedding: targetEmb });
          for (let q = 0; q < 5; q += 1) {
            const hits = await fsMain.search(`${uniqueTerm} snapshot isolation`, {
              embedding: targetEmb,
              limit: 10,
            });
            if (hits.length === 0 || hits[0].path !== "docs/target_spec.md") {
              throw new Error(`W6 unexpected search hits: ${JSON.stringify(hits.slice(0, 2))}`);
            }
          }
        },
      }),
    );

    // -------------------------------------------------------------------------
    // W7: Mount Gateway Delta Tree + 50 Blob/Range GETs on 5,000-file monorepo
    // -------------------------------------------------------------------------
    const gwSecret = "bench-gateway-secret-key-32bytes!!";
    const gwMain = createGatewayHandler({ fs: fsMain, signingSecret: gwSecret });
    const mainToken = await gwMain.mintToken({ sessionId: "mount-bench", ttlSecs: 3600 });
    const authHeaders = { Authorization: `Bearer ${mainToken.accessToken}` };

    results.push(
      await runBenchWorkload({
        id: "W7",
        name: `Gateway Delta Tree + 50 Blob GETs (${opts.treeFiles} files)`,
        warmup: 2,
        runs: scaleRuns(10),
        unitCount: 51,
        unitLabel: "reqs",
        proxy,
        step: async () => {
          const sinceCommit = Math.max(1, mainHeadCommitId - 5);
          const treeRes = await gwMain(
            new Request(`http://gw.local/v1/tree?since_commit=${sinceCommit}`, {
              method: "GET",
              headers: authHeaders,
            }),
          );
          if (treeRes.status !== 200) {
            throw new Error(`W7 tree status ${treeRes.status}`);
          }
          const treeJson = await treeRes.json();
          if (typeof treeJson.headCommitId !== "number") {
            throw new Error("W7 missing headCommitId");
          }
          for (let i = 1; i <= 40; i += 1) {
            const sha = seededShas[i * 3];
            const res = await gwMain(
              new Request(`http://gw.local/v1/blobs/${sha}`, {
                method: "GET",
                headers: authHeaders,
              }),
            );
            if (res.status !== 200) {
              throw new Error(`W7 blob status ${res.status}`);
            }
            const ab = await res.arrayBuffer();
            if (ab.byteLength < 400) {
              throw new Error(`W7 short blob ${ab.byteLength}`);
            }
          }
          for (let i = 41; i <= 50; i += 1) {
            const sha = seededShas[i * 3];
            const res = await gwMain(
              new Request(`http://gw.local/v1/blobs/${sha}`, {
                method: "GET",
                headers: { ...authHeaders, Range: "bytes=0-127" },
              }),
            );
            if (res.status !== 206) {
              throw new Error(`W7 range status ${res.status}`);
            }
            const ab = await res.arrayBuffer();
            if (ab.byteLength !== 128) {
              throw new Error(`W7 range byteLength ${ab.byteLength}`);
            }
          }
        },
      }),
    );

    // -------------------------------------------------------------------------
    // W8: Gateway 25-File Commit + 120-Commit SSE Replay (on 5,000-file monorepo)
    // -------------------------------------------------------------------------
    // Ensure at least 125 commits exist on wsMain for Last-Event-ID replay
    while (mainHeadCommitId < 130) {
      const padTurn = fsMain.beginTurn({
        sessionId: "sse-pad",
        turnId: `pad-${mainHeadCommitId}`,
      });
      await padTurn.writeFile(
        `logs/event_${mainHeadCommitId % 25}.txt`,
        `commit event payload ${mainHeadCommitId}\n`,
      );
      const out = await padTurn.commit(`pad ${mainHeadCommitId}`);
      mainHeadCommitId = out.headCommitId;
    }

    const sseHeaders = {
      Authorization: `Bearer ${mainToken.accessToken}`,
      "content-type": "application/json",
    };
    let w8Seq = 0;

    results.push(
      await runBenchWorkload({
        id: "W8",
        name: "Gateway 25-File Commit + 120-Commit SSE Replay",
        warmup: 2,
        runs: scaleRuns(10),
        unitCount: 145,
        unitLabel: "events",
        proxy,
        step: async () => {
          w8Seq += 1;
          const blobs = [];
          const mutations = [];
          for (let f = 0; f < 25; f += 1) {
            const text = `gateway pushed file ${f} seq ${w8Seq}\n`;
            const buf = Buffer.from(text, "utf8");
            const sha = sha256Hex(buf);
            blobs.push({ sha256: sha, contentBase64: buf.toString("base64") });
            mutations.push({
              op: "write",
              path: `apps/gateway-sync/file_${String(f).padStart(2, "0")}.txt`,
              sha256: sha,
              byteSize: buf.length,
              mode: 0o100644,
            });
          }
          const commitRes = await gwMain(
            new Request("http://gw.local/v1/commits", {
              method: "POST",
              headers: sseHeaders,
              body: JSON.stringify({
                turnId: `gw-turn-${w8Seq}`,
                message: `gw commit ${w8Seq}`,
                blobs,
                mutations,
              }),
            }),
          );
          if (commitRes.status !== 200) {
            throw new Error(`W8 commit status ${commitRes.status}`);
          }
          const commitJson = await commitRes.json();
          mainHeadCommitId = commitJson.commitId;

          const sinceId = mainHeadCommitId - 120;
          const abort = new AbortController();
          const sseRes = await gwMain(
            new Request("http://gw.local/v1/events", {
              method: "GET",
              headers: {
                Authorization: `Bearer ${mainToken.accessToken}`,
                "Last-Event-ID": String(sinceId),
              },
              signal: abort.signal,
            }),
          );
          if (sseRes.status !== 200 || !sseRes.body) {
            throw new Error(`W8 sse status ${sseRes.status}`);
          }
          const reader = sseRes.body.getReader();
          const decoder = new TextDecoder();
          let acc = "";
          let seenTarget = false;
          while (!seenTarget) {
            const { value, done } = await reader.read();
            if (done) break;
            acc += decoder.decode(value, { stream: true });
            if (acc.includes(`id: ${mainHeadCommitId}\n`)) {
              seenTarget = true;
            }
          }
          abort.abort();
          try {
            await reader.cancel();
          } catch {
            // expected on abort
          }
          if (!seenTarget) {
            throw new Error(`W8 SSE replay did not reach head commit ${mainHeadCommitId}`);
          }
        },
      }),
    );

    // -------------------------------------------------------------------------
    // W9: 8-Agent Concurrent Turn Burst on 5,000-file monorepo (8 x 25 = 200 files)
    // -------------------------------------------------------------------------
    let w9Seq = 0;
    results.push(
      await runBenchWorkload({
        id: "W9",
        name: `8-Agent Concurrent Burst 8x25 (${opts.treeFiles} files)`,
        warmup: 2,
        runs: scaleRuns(8),
        unitCount: 200,
        unitLabel: "files",
        proxy,
        step: async () => {
          w9Seq += 1;
          await Promise.all(
            Array.from({ length: 8 }, async (_, agentIdx) => {
              const turn = fsMain.beginTurn({
                sessionId: `agent-${agentIdx}`,
                turnId: `w9-${w9Seq}-a${agentIdx}`,
              });
              for (let f = 0; f < 25; f += 1) {
                await turn.writeFile(
                  `apps/agents/a${agentIdx}/module_${String(f).padStart(2, "0")}.ts`,
                  makeTsFileContent(agentIdx * 25 + f, `c-${w9Seq}`, opts.treeFiles),
                );
              }
              const out = await turn.commit(`agent ${agentIdx} batch ${w9Seq}`);
              if (!(out.commitId > 0) || out.idempotent) {
                throw new Error(`W9 agent ${agentIdx} commit mismatch`);
              }
            }),
          );
        },
      }),
    );

    // -------------------------------------------------------------------------
    // Optional Batch SDK & Skip-Scan Showcase Workloads (B1..B3)
    // -------------------------------------------------------------------------
    const batchResults = [];
    if (typeof fsMain.readFiles === "function") {
      batchResults.push(
        await runBenchWorkload({
          id: "B1",
          name: `100-File Batch Read fs.readFiles (${opts.treeFiles} files)`,
          warmup: 2,
          runs: scaleRuns(12),
          unitCount: 100,
          unitLabel: "reads",
          proxy,
          step: async (iter) => {
            const baseIdx = ((iter + 10) * 37) % Math.max(1, moduleCount - 120);
            const paths = Array.from({ length: 100 }, (_, i) =>
              monorepoPathForIndex(baseIdx + i, opts.treeFiles),
            );
            const bufs = await fsMain.readFiles(paths);
            if (bufs.length !== 100 || bufs[0].length < 400) {
              throw new Error(`B1 unexpected batch read count ${bufs.length}`);
            }
          },
        }),
      );

      let b2Seq = 0;
      batchResults.push(
        await runBenchWorkload({
          id: "B2",
          name: `100-File Batch Write turn.writeFiles + Commit (${opts.treeFiles} files)`,
          warmup: 2,
          runs: scaleRuns(10),
          unitCount: 100,
          unitLabel: "files",
          proxy,
          step: async () => {
            b2Seq += 1;
            const turn = fsMain.beginTurn({ sessionId: "agent-b2", turnId: `b2-turn-${b2Seq}` });
            const items = [];
            for (let i = 0; i < 50; i += 1) {
              const targetIdx = (120 + i * 13) % moduleCount;
              items.push({
                path: monorepoPathForIndex(targetIdx, opts.treeFiles),
                content: makeTsFileContent(targetIdx, `b2-${b2Seq}`, opts.treeFiles),
              });
            }
            for (let i = 0; i < 50; i += 1) {
              items.push({
                path: `apps/web/src/batch/run_${b2Seq}/card_${String(i).padStart(3, "0")}.tsx`,
                content: makeTsFileContent(20000 + i, `b2-${b2Seq}`, opts.treeFiles),
              });
            }
            await turn.writeFiles(items);
            const out = await turn.commit(`b2 batch ${b2Seq}`);
            if (!(out.commitId > 0) || out.idempotent) {
              throw new Error("B2 batch commit failed");
            }
            mainHeadCommitId = out.headCommitId;
          },
        }),
      );

      let b3Seq = 0;
      batchResults.push(
        await runBenchWorkload({
          id: "B3",
          name: `VirtualShell Root & Package Skip-Scan ls (${opts.treeFiles} files)`,
          warmup: 2,
          runs: scaleRuns(12),
          unitCount: 3,
          unitLabel: "dirs",
          proxy,
          step: async () => {
            b3Seq += 1;
            const turn = fsMain.beginTurn({
              sessionId: "ls-probe",
              turnId: `b3-ls-${b3Seq}`,
            });
            const res = await turn.exec(
              "ls / >/dev/null && ls packages >/dev/null && ls packages/pkg_05/src >/dev/null",
            );
            if (res.exitCode !== 0) {
              throw new Error(`B3 ls failed: ${res.stderr}`);
            }
          },
        }),
      );
    }

    let baselineMap = null;
    if (opts.compareJson) {
      const parsed = JSON.parse(readFileSync(opts.compareJson, "utf8"));
      const baseList = parsed.results ?? parsed.baseline ?? [];
      baselineMap = new Map(baseList.map((r) => [r.id, r]));
      assertCompareGate(opts, results, baseList);
    }

    const tableMd = formatSingleTable(results, baselineMap);
    const batchMd =
      batchResults.length > 0
        ? `\n#### Batch SDK & Skip-Scan Workloads\n\n${formatSingleTable(batchResults, null)}\n`
        : "";
    const fullMd =
      `### BrainFS Local-Postgres Benchmark: ${opts.label} (${opts.treeFiles.toLocaleString()}-File Monorepo)\n\n` +
      `- Seed ${opts.treeFiles.toLocaleString()} monorepo files: **${seedTreeMs.toFixed(1)} ms**\n\n` +
      `${tableMd}\n${batchMd}`;

    if (!opts.quiet) {
      process.stdout.write(`\n${fullMd}\n`);
    }

    const payload = {
      label: opts.label,
      repoRoot: opts.repoRoot,
      treeFiles: opts.treeFiles,
      seedTreeMs,
      pinsSeeded,
      timestamp: new Date().toISOString(),
      results,
      batchResults,
    };

    if (opts.jsonOut) {
      mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
      writeFileSync(opts.jsonOut, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    }
    if (opts.mdOut) {
      mkdirSync(path.dirname(opts.mdOut), { recursive: true });
      writeFileSync(opts.mdOut, fullMd, "utf8");
    }
  } finally {
    await proxy.close();
    if (cleanupEphemeral) {
      cleanupEphemeral();
    }
  }
}

/**
 * True when Node started this module as its entry point. Node 22.18+ and 24.2+ set
 * import.meta.main; on a release without it, argv[1] is the entry as a path or, with
 * --entry-url, as a file URL, and Node runs the real path of a symlink.
 */
export function isEntryPoint(meta, argv1) {
  if (typeof meta.main === "boolean") return meta.main;
  if (!argv1) return false;
  try {
    const entry = argv1.startsWith("file:") ? fileURLToPath(argv1) : path.resolve(argv1);
    return realpathSync(entry) === realpathSync(fileURLToPath(meta.url));
  } catch {
    return false;
  }
}

// Run only as a script, so tests can import aggregateRuns and evaluateRegressionGate.
if (isEntryPoint(import.meta, process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`bench-postgres failed: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
