import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BrainFs, type ProjectionRegistration } from "@braingrid/brainfs";
import { createGatewayHandler, mintGatewayToken } from "@braingrid/brainfs/gateway";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fsckEveryWorkspace } from "./helpers/fsck.js";
import { PausableTcpProxy } from "./helpers/pausable-tcp-proxy.js";
import {
  DOCKER_ENV,
  dropTestDatabase,
  removeContainer,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-17: kernel mounts (Linux FUSE3 and macOS NFSv3) save closed changed files in the
// background. Every call here is async, because the test proxy and the gateway run on this
// Node event loop.

const REPO_ROOT = resolve(import.meta.dirname, "../..");
// BRAINFS_TEST_TARGET_DIR points the binaries to another cargo target directory, for example one
// that a fix proof shares between the checkouts it builds.
const TARGET_DIR = process.env.BRAINFS_TEST_TARGET_DIR ?? join(REPO_ROOT, "target");
const LINUX_TRIPLE =
  process.arch === "arm64" ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl";
const LOCAL_BRAINFS_BIN = join(TARGET_DIR, "debug/brainfs");
const LINUX_BRAINFS_BIN =
  process.env.BRAINFS_LINUX_BIN ?? join(TARGET_DIR, LINUX_TRIPLE, "debug/brainfs");
const LINUX_IMAGE = "alpine:3.20";
const SECRET = "bfs17-auto-save-signing-secret-0123456789";

interface ShResult {
  code: number;
  stdout: string;
  stderr: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Condition did not become true within ${timeoutMs}ms`);
}

function run(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<ShResult> {
  return new Promise((resolveRun) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: 60_000, env, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code =
          err === null ? 0 : typeof err.code === "number" ? err.code : err.killed ? 137 : 1;
        resolveRun({ code, stdout, stderr });
      },
    );
  });
}

/** Runs a cargo build of this checkout into TARGET_DIR and throws on a failure. */
function cargoBuild(args: string[]): Promise<void> {
  return new Promise((resolveBuild, rejectBuild) => {
    execFile(
      "cargo",
      args,
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 1_200_000,
        env: { ...process.env, CARGO_TARGET_DIR: TARGET_DIR },
        maxBuffer: 64 * 1024 * 1024,
      },
      (err, _stdout, stderr) =>
        err === null
          ? resolveBuild()
          : rejectBuild(new Error(`cargo ${args.join(" ")} failed:\n${stderr.slice(-4000)}`)),
    );
  });
}

// A fix proof runs this file in a fresh checkout of each commit. BRAINFS_TEST_BUILD=1 builds the
// mount binaries of that checkout first, so the test runs that commit's code. A shared target
// directory keeps the registry crates; the workspace crates are cleaned first, because cargo
// judges them fresh by the sources of the checkout that built them last.
beforeAll(async () => {
  if (process.env.BRAINFS_TEST_BUILD !== "1") {
    return;
  }
  const crates = [
    "brainfs-core",
    "brainfs-shell",
    "brainfs-gateway",
    "brainfs-mount",
    "brainfs-cli",
  ];
  const only = crates.flatMap((c) => ["-p", c]);
  await cargoBuild(["clean", ...only]);
  await cargoBuild(["clean", "--target", LINUX_TRIPLE, ...only]);
  await cargoBuild(["build", "-p", "brainfs-cli", "--locked"]);
  await cargoBuild(["zigbuild", "--target", LINUX_TRIPLE, "-p", "brainfs-cli", "--locked"]);
}, 1_800_000);

/** Where a mount runs: a Linux container with FUSE3, or the macOS host with NFSv3. */
interface Harness {
  readonly label: string;
  readonly linux: boolean;
  readonly brainfsBin: string;
  readonly gatewayHost: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** A fresh, absolute mountpoint path in the harness. */
  newMountDir(tag: string): Promise<string>;
  /** The canonical path of a directory in the harness, as the daemon computes it. */
  canonical(dir: string): Promise<string>;
  baseEnv(): Record<string, string>;
  /** Run `sh -c script sh ...args` in the harness. */
  sh(script: string, env: Record<string, string>, args?: string[]): Promise<ShResult>;
  /** Start `sh -c script sh ...args` in the background and return at once. */
  shDetached(script: string, env: Record<string, string>, args?: string[]): Promise<void>;
  removeDir(dir: string): Promise<void>;
}

class LinuxFuseHarness implements Harness {
  readonly label = "Linux FUSE3";
  readonly linux = true;
  readonly brainfsBin = "/usr/local/bin/brainfs";
  readonly gatewayHost = "host.docker.internal";
  private containerId = "";

  async start(): Promise<void> {
    if (!existsSync(LINUX_BRAINFS_BIN)) {
      throw new Error(
        `Missing static Linux binary at ${LINUX_BRAINFS_BIN}; run cargo zigbuild --target ${
          process.arch === "arm64" ? "aarch64" : "x86_64"
        }-unknown-linux-musl -p brainfs-cli first`,
      );
    }
    const res = await run(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        `brainfs-bfs17-fuse-${randomUUID().slice(0, 8)}`,
        "--device",
        "/dev/fuse",
        "--cap-add",
        "SYS_ADMIN",
        "--security-opt",
        "apparmor:unconfined",
        "--add-host",
        "host.docker.internal:host-gateway",
        "-v",
        `${LINUX_BRAINFS_BIN}:${this.brainfsBin}:ro`,
        LINUX_IMAGE,
        "sleep",
        "3600",
      ],
      DOCKER_ENV,
    );
    if (res.code !== 0) {
      throw new Error(`docker run failed: ${res.stderr}`);
    }
    this.containerId = res.stdout.trim();
  }

  async stop(): Promise<void> {
    if (this.containerId) {
      removeContainer(this.containerId);
    }
  }

  async newMountDir(tag: string): Promise<string> {
    return `/mnt/${tag}-${randomUUID().slice(0, 6)}`;
  }

  async canonical(dir: string): Promise<string> {
    return dir;
  }

  baseEnv(): Record<string, string> {
    return { PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/root", TMPDIR: "/tmp" };
  }

  private execArgs(env: Record<string, string>): string[] {
    const flags: string[] = [];
    for (const [k, v] of Object.entries(env)) {
      flags.push("-e", `${k}=${v}`);
    }
    return flags;
  }

  sh(script: string, env: Record<string, string>, args: string[] = []): Promise<ShResult> {
    return run(
      "docker",
      ["exec", ...this.execArgs(env), this.containerId, "sh", "-c", script, "sh", ...args],
      DOCKER_ENV,
    );
  }

  async shDetached(script: string, env: Record<string, string>, args: string[] = []) {
    const res = await run(
      "docker",
      ["exec", "-d", ...this.execArgs(env), this.containerId, "sh", "-c", script, "sh", ...args],
      DOCKER_ENV,
    );
    if (res.code !== 0) {
      throw new Error(`docker exec -d failed: ${res.stderr}`);
    }
  }

  async removeDir(dir: string): Promise<void> {
    await this.sh('umount -l "$1" 2>/dev/null; rm -rf "$1"', this.baseEnv(), [dir]);
  }
}

class MacNfsHarness implements Harness {
  readonly label = "macOS NFSv3";
  readonly linux = false;
  readonly brainfsBin = LOCAL_BRAINFS_BIN;
  readonly gatewayHost = "127.0.0.1";
  private readonly parents: string[] = [];

  async start(): Promise<void> {
    if (!existsSync(LOCAL_BRAINFS_BIN)) {
      throw new Error(`Missing ${LOCAL_BRAINFS_BIN}; run pnpm build first`);
    }
  }

  async stop(): Promise<void> {
    for (const p of this.parents) {
      rmSync(p, { recursive: true, force: true });
    }
  }

  async newMountDir(tag: string): Promise<string> {
    const parent = mkdtempSync(join(tmpdir(), `brainfs-bfs17-${tag}-`));
    this.parents.push(parent);
    return join(parent, "ws");
  }

  async canonical(dir: string): Promise<string> {
    return existsSync(dir) ? realpathSync(dir) : dir;
  }

  baseEnv(): Record<string, string> {
    return { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: homedir(), TMPDIR: tmpdir() };
  }

  sh(script: string, env: Record<string, string>, args: string[] = []): Promise<ShResult> {
    return run("/bin/sh", ["-c", script, "sh", ...args], env);
  }

  async shDetached(): Promise<void> {
    throw new Error("open-writer scenarios run on Linux FUSE3 only");
  }

  async removeDir(): Promise<void> {
    // the parent directory is removed in stop()
  }
}

let databaseUrl = "";
let testDb: TestDatabase | null = null;

beforeAll(async () => {
  testDb = await startTestPostgresContainer();
  databaseUrl = testDb.url;
  return new Promise<void>((resolveMigrate, rejectMigrate) => {
    execFile(
      LOCAL_BRAINFS_BIN,
      ["migrate", "--with-search", "--database-url", databaseUrl],
      { encoding: "utf8", timeout: 60_000 },
      (err) => (err ? rejectMigrate(err) : resolveMigrate()),
    );
  });
});

afterAll(async () => {
  await dropTestDatabase(testDb);
});

/** One mounted workspace with its gateway, proxy and host handle. */
class MountedWorkspace {
  readonly env: Record<string, string>;

  private constructor(
    readonly h: Harness,
    readonly ws: string,
    readonly hostFs: BrainFs,
    readonly proxy: PausableTcpProxy,
    readonly dir: string,
    private readonly closeServer: () => void,
    tokens: { accessToken: string; refreshToken: string },
    proxyPort: number,
  ) {
    this.env = {
      ...h.baseEnv(),
      BRAINFS_GATEWAY_URL: `http://${h.gatewayHost}:${proxyPort}`,
      BRAINFS_TOKEN: tokens.accessToken,
      BRAINFS_REFRESH_TOKEN: tokens.refreshToken,
    };
  }

  static async open(
    h: Harness,
    tag: string,
    opts: {
      seed?: Record<string, string>;
      projections?: ProjectionRegistration[];
      mountFlags?: string[] | null;
    } = {},
  ): Promise<MountedWorkspace> {
    const ws = `kernos-${tag}-${randomUUID().slice(0, 6)}`;
    // Blobs over 256 KiB need an object store.
    const objectStoreDir = mkdtempSync(join(tmpdir(), `brainfs-bfs17-obj-${tag}-`));
    const hostFs = await BrainFs.open({
      workspaceId: ws,
      databaseUrl,
      objectStoreDir,
      projections: opts.projections,
    });
    const seed = hostFs.beginTurn({ sessionId: "seed", turnId: "t1" });
    for (const [path, content] of Object.entries(opts.seed ?? { "README.md": "# kernos\n" })) {
      await seed.writeFile(path, content);
    }
    await seed.commit("seed");

    const gateway = createGatewayHandler({ fs: hostFs, signingSecret: SECRET });
    const server = await gateway.listen();
    const proxy = new PausableTcpProxy(server.port);
    const proxyPort = await proxy.start();
    const tokens = await mintGatewayToken({
      databaseUrl,
      signingSecret: SECRET,
      workspaceId: ws,
      sessionId: `bfs17-${tag}`,
    });
    const dir = await h.newMountDir(tag);
    const mw = new MountedWorkspace(
      h,
      ws,
      hostFs,
      proxy,
      dir,
      () => {
        server.close();
        rmSync(objectStoreDir, { recursive: true, force: true });
      },
      tokens,
      proxyPort,
    );
    if (opts.mountFlags !== null) {
      try {
        await mw.mount(opts.mountFlags ?? []);
      } catch (err) {
        await mw.close();
        throw err;
      }
    }
    return mw;
  }

  async cli(...args: string[]): Promise<ShResult> {
    return this.h.sh(`exec "${this.h.brainfsBin}" "$@"`, this.env, args);
  }

  async mount(flags: string[] = []): Promise<void> {
    const res = await this.cli("mount", "--daemon", ...flags, this.dir);
    if (res.code !== 0) {
      throw new Error(`mount failed (${res.code}): ${res.stderr}${res.stdout}`);
    }
  }

  async status(): Promise<{
    ok: boolean;
    backend: string;
    dirtyFiles: number;
    autoSyncMs: number;
    lastAutoSyncError: string | null;
  }> {
    const res = await this.cli("status", this.dir, "--json");
    if (res.code !== 0) {
      throw new Error(`status failed: ${res.stderr}`);
    }
    return JSON.parse(res.stdout);
  }

  /** Write `content` to `rel` through the mount, and close the file. */
  async write(rel: string, content: string): Promise<void> {
    const res = await this.h.sh(
      'mkdir -p "$(dirname "$1/$2")" && printf "%s" "$3" > "$1/$2"',
      this.env,
      [this.dir, rel, content],
    );
    if (res.code !== 0) {
      throw new Error(`write ${rel} failed: ${res.stderr}`);
    }
  }

  /** Read `rel` through the mount, or null when it does not exist. */
  async read(rel: string): Promise<string | null> {
    const res = await this.h.sh('cat "$1/$2"', this.env, [this.dir, rel]);
    return res.code === 0 ? res.stdout : null;
  }

  async head(): Promise<number> {
    return (await this.hostFs.stat()).headCommitId;
  }

  async workspaceText(rel: string): Promise<string | null> {
    if ((await this.hostFs.statFile(rel)) === null) {
      return null;
    }
    return this.hostFs.readText(rel);
  }

  /** The pid of the mount daemon of this directory. */
  async daemonPid(): Promise<number | null> {
    const res = await this.h.sh(
      // `[b]rainfs` does not match the command line of this shell itself.
      'pgrep -f "[b]rainfs mount .*$1\\$" | head -n 1',
      this.env,
      [this.dir],
    );
    const pid = Number.parseInt(res.stdout.trim(), 10);
    return Number.isFinite(pid) ? pid : null;
  }

  async runtimeDir(): Promise<string> {
    const canonical = await this.h.canonical(this.dir);
    const hash16 = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
    return `${this.env.TMPDIR}/brainfs-mnt-${hash16}`;
  }

  /** The daemon log, to explain a failed expectation. */
  async daemonLog(): Promise<string> {
    const res = await this.h.sh('tail -n 40 "$1/daemon.log"', this.env, [await this.runtimeDir()]);
    return res.stdout;
  }

  async saveRequests(): Promise<number> {
    return (
      this.proxy.requestCount("/v1/tree") +
      this.proxy.requestCount("/v1/commits") +
      this.proxy.requestCount("/v1/blobs")
    );
  }

  async close(): Promise<void> {
    this.proxy.releaseHeld();
    this.proxy.resume();
    await this.cli("unmount", "--force", this.dir);
    await this.h.removeDir(this.dir);
    await this.proxy.close();
    this.closeServer();
  }
}

/** Open a workspace, run `body`, and always clean up. */
async function withMount(
  h: Harness,
  tag: string,
  opts: Parameters<typeof MountedWorkspace.open>[2],
  body: (m: MountedWorkspace) => Promise<void>,
): Promise<void> {
  const m = await MountedWorkspace.open(h, tag, opts);
  try {
    await body(m);
  } finally {
    await m.close();
  }
}

/**
 * A process in the harness that opens `rel` for appending (or truncates it), writes `first`, and
 * keeps the file open until `release()`. Then it writes `last` (when given) to the same
 * descriptor and closes it. Linux FUSE3 only.
 */
async function holdOpen(
  m: MountedWorkspace,
  rel: string,
  first: string,
  last = "",
  truncate = false,
): Promise<{ release: () => Promise<void>; closed: () => Promise<boolean> }> {
  const id = randomUUID().slice(0, 8);
  const gate = `/tmp/gate-${id}`;
  const done = `/tmp/done-${id}`;
  const ready = `/tmp/ready-${id}`;
  await m.h.shDetached(
    [
      'mkdir -p "$(dirname "$1/$2")"',
      truncate ? 'exec 3>"$1/$2"' : 'exec 3>>"$1/$2"',
      'printf "%s" "$3" >&3',
      'touch "$7"',
      'while [ ! -e "$5" ]; do sleep 0.05; done',
      'printf "%s" "$4" >&3',
      "exec 3>&-",
      'touch "$6"',
    ].join("\n"),
    m.env,
    [m.dir, rel, first, last, gate, done, ready],
  );
  // The ready file proves the descriptor is open, also when `first` is empty.
  await waitUntil(async () => (await m.h.sh('test -e "$1"', m.env, [ready])).code === 0, 5000);
  await waitUntil(async () => ((await m.read(rel)) ?? "").endsWith(first), 5000);
  return {
    release: async () => {
      await m.h.sh('touch "$1"', m.env, [gate]);
      await waitUntil(async () => (await m.h.sh('test -e "$1"', m.env, [done])).code === 0, 5000);
    },
    closed: async () => (await m.h.sh('test -e "$1"', m.env, [done])).code === 0,
  };
}

const harnesses: Harness[] = [new LinuxFuseHarness()];
if (process.platform === "darwin") {
  harnesses.push(new MacNfsHarness());
}

describe.each(harnesses)("BFS-17 background saves on $label", (h) => {
  beforeAll(async () => {
    await h.start();
  });

  afterAll(async () => {
    await h.stop();
  });

  it.runIf(h.linux)("BFS-17 AC1: A closed edit survives a killed mount", async () => {
    await withMount(h, "ac1", {}, async (m) => {
      await m.write("notes/today.md", "saved-before-crash\n");
      await sleep(2000);
      const pid = await m.daemonPid();
      expect(pid).not.toBeNull();
      await m.h.sh('kill -KILL "$1"', m.env, [String(pid)]);
      await waitUntil(async () => (await m.daemonPid()) === null, 5000);

      expect(await m.workspaceText("notes/today.md")).toBe("saved-before-crash\n");
      const [newest] = await m.hostFs.fileHistory("notes/today.md", 1);
      expect(newest?.message).toBe("auto-sync");
      expect(newest?.commitId).toBe(await m.head());
    });
  });

  it("BFS-17 AC2: The host reads an edit with no flush", async () => {
    await withMount(h, "ac2", {}, async (m) => {
      await m.write("src/app.ts", "export const ready = true;\n");
      const reader = await BrainFs.open({ workspaceId: m.ws, databaseUrl });
      await waitUntil(
        async () =>
          (await reader.statFile("src/app.ts")) !== null &&
          (await reader.readText("src/app.ts")) === "export const ready = true;\n",
        2500,
      );
      const st = await m.status();
      expect(st.ok).toBe(true);
      expect(st.backend).not.toBe("sync-watch");
    });
  });

  it("BFS-17 AC3: Fifty quick writes make one commit", async () => {
    await withMount(h, "ac3", {}, async (m) => {
      const before = await m.head();
      const res = await m.h.sh(
        [
          'mkdir -p "$1/burst"',
          "i=1",
          'while [ "$i" -le 50 ]; do',
          '  n=$(printf "%02d" "$i")',
          '  printf "burst-%s\\n" "$n" > "$1/burst/f$n.txt"',
          "  sleep 0.02",
          "  i=$((i + 1))",
          "done",
        ].join("\n"),
        m.env,
        [m.dir],
      );
      expect(res.code).toBe(0);
      await waitUntil(async () => (await m.head()) > before, 3000);
      const after = await m.head();
      for (let i = 1; i <= 50; i++) {
        const n = String(i).padStart(2, "0");
        const [rev] = await m.hostFs.fileHistory(`burst/f${n}.txt`, 1);
        expect(rev?.commitId, `burst/f${n}.txt`).toBe(after);
      }
      await sleep(3000);
      expect(await m.head()).toBe(after);
    });
  });

  describe("BFS-17 AC5: An idle mount makes no save request", () => {
    it("BFS-17 AC5.1: the operator mounted the workspace and changed nothing", async () => {
      await withMount(h, "ac5-1", {}, async (m) => {
        await sleep(500);
        m.proxy.resetCounts();
        await sleep(5000);
        expect(await m.saveRequests(), JSON.stringify(m.proxy.requests())).toBe(0);
      });
    });

    it("BFS-17 AC5.2: a background save committed a.txt 2000 ms ago", async () => {
      await withMount(h, "ac5-2", {}, async (m) => {
        await m.write("a.txt", "a\n");
        await waitUntil(async () => (await m.workspaceText("a.txt")) === "a\n", 3000);
        await sleep(2000);
        m.proxy.resetCounts();
        await sleep(5000);
        expect(await m.saveRequests(), JSON.stringify(m.proxy.requests())).toBe(0);
      });
    });

    it.runIf(h.linux)(
      "BFS-17 AC5.3: a process holds logs/run.log open for writing and the other files saved",
      async () => {
        await withMount(h, "ac5-3", {}, async (m) => {
          const gate = `/tmp/release-${randomUUID().slice(0, 6)}`;
          await m.h.shDetached(
            [
              'mkdir -p "$1/logs"',
              'exec 3>"$1/logs/run.log"',
              'printf "part-1\\n" >&3',
              'while [ ! -e "$2" ]; do sleep 0.1; done',
              "exec 3>&-",
            ].join("\n"),
            m.env,
            [m.dir, gate],
          );
          await m.write("src/done.ts", "done\n");
          await waitUntil(async () => (await m.workspaceText("src/done.ts")) === "done\n", 3000);
          await sleep(1500);
          m.proxy.resetCounts();
          await sleep(5000);
          expect(await m.saveRequests(), JSON.stringify(m.proxy.requests())).toBe(0);
          expect(await m.workspaceText("logs/run.log")).toBeNull();
          await m.h.sh('touch "$1"', m.env, [gate]);
        });
      },
    );

    it("BFS-17 AC5.4: a process opened src/app.ts read-write and closed it with no write", async () => {
      await withMount(h, "ac5-4", { seed: { "src/app.ts": "seeded\n" } }, async (m) => {
        await sleep(500);
        const res = await m.h.sh('exec 3<>"$1/src/app.ts"; exec 3>&-', m.env, [m.dir]);
        expect(res.code).toBe(0);
        m.proxy.resetCounts();
        await sleep(5000);
        expect(await m.saveRequests(), JSON.stringify(m.proxy.requests())).toBe(0);
      });
    });
  });

  it.runIf(h.linux)(
    "BFS-17 AC5.5: a saved 8 MiB log open for appending is not read again on each save",
    async () => {
      const big = "z".repeat(8 * 1024 * 1024);
      await withMount(h, "ac5-5", { seed: { "logs/run.log": big } }, async (m) => {
        const writer = await holdOpen(m, "logs/run.log", "more\n");
        const pid = await m.daemonPid();
        expect(pid).not.toBeNull();
        const rchar = async () => {
          const io = await m.h.sh('cat "/proc/$1/io"', m.env, [String(pid)]);
          return Number(/rchar: (\d+)/.exec(io.stdout)?.[1] ?? Number.NaN);
        };
        await sleep(2500);
        const before = await rchar();
        for (let i = 1; i <= 3; i++) {
          const head = await m.head();
          await m.write(`src/f${i}.ts`, `export const f${i} = ${i};\n`);
          await waitUntil(async () => (await m.head()) > head, 5000);
        }
        const read = (await rchar()) - before;
        expect(read, `the daemon read ${read} bytes`).toBeLessThan(4 * 1024 * 1024);
        expect(await m.workspaceText("logs/run.log")).toBe(big);
        await writer.release();
      });
    },
  );

  describe("BFS-17 AC8: The flag sets when a closed edit is saved", () => {
    const rows: Array<{ n: number; flags: string[]; wait: number; saved: boolean }> = [
      { n: 1, flags: [], wait: 2500, saved: true },
      { n: 2, flags: ["--auto-sync-ms", "250"], wait: 1200, saved: true },
      { n: 3, flags: ["--auto-sync-ms", "0"], wait: 4000, saved: false },
      {
        n: 4,
        flags: ["--auto", "--fuse-probe-override", "enoent", "--auto-sync-ms", "0"],
        wait: 4000,
        saved: false,
      },
      { n: 5, flags: ["--auto", "--fuse-probe-override", "enoent"], wait: 2500, saved: true },
    ];
    it.each(rows)("BFS-17 AC8.$n: mount $flags", async ({ n, flags, wait, saved }) => {
      await withMount(h, `ac8-${n}`, { mountFlags: flags }, async (m) => {
        await m.write("tune/a.txt", "tuned\n");
        await sleep(wait);
        expect(await m.workspaceText("tune/a.txt")).toBe(saved ? "tuned\n" : null);
      });
    });

    // R7 (D19 replaced the 50 ms floor of D12): the fallback uses a small value as given.
    it("BFS-17 AC8.6: the sync --watch fallback scans at a small given interval", async () => {
      await withMount(
        h,
        "ac8-6",
        { mountFlags: ["--auto", "--fuse-probe-override", "enoent", "--auto-sync-ms", "10"] },
        async (m) => {
          const st = JSON.parse((await m.cli("status", m.dir, "--json")).stdout) as {
            autoSyncMs: number;
          };
          expect(st.autoSyncMs).toBe(10);
          await m.write("tune/a.txt", "tuned\n");
          await waitUntil(async () => (await m.workspaceText("tune/a.txt")) === "tuned\n", 5000);
        },
      );
    });
  });

  describe("BFS-17 AC9: A value out of range is refused", () => {
    it.each([
      { n: 1, value: "3600001" },
      { n: 2, value: "-1" },
      { n: 3, value: "abc" },
      { n: 4, value: "1.5" },
    ])("BFS-17 AC9.$n: --auto-sync-ms $value", async ({ value }) => {
      await withMount(h, "ac9", { mountFlags: null }, async (m) => {
        const res = await m.cli("mount", "--daemon", "--auto-sync-ms", value, m.dir);
        expect(res.code).toBe(2);
        expect(res.stderr).toContain("from 0 to 3600000");
        const mounts = await m.h.sh(m.h.linux ? "cat /proc/mounts" : "mount", m.env);
        expect(mounts.stdout).not.toContain(m.dir);
      });
    });
  });

  it.runIf(h.linux)("BFS-17 AC4: A file open for writing is not saved", async () => {
    await withMount(h, "ac4", {}, async (m) => {
      const writer = await holdOpen(m, "logs/run.log", "part-1\n");
      await m.write("src/done.ts", "export const done = true;\n");
      await sleep(2500);
      expect(await m.workspaceText("src/done.ts")).toBe("export const done = true;\n");
      expect(await m.workspaceText("logs/run.log")).toBeNull();
      await writer.release();
    });
  });

  it.runIf(h.linux)("BFS-17 AC15: The file saves after its last writer closes", async () => {
    await withMount(h, "ac15", {}, async (m) => {
      const first = await holdOpen(m, "logs/run.log", "part-1\n");
      const second = await holdOpen(m, "logs/run.log", "part-2\n");
      expect(await m.read("logs/run.log")).toBe("part-1\npart-2\n");
      await first.release();
      await sleep(3000);
      expect(await m.workspaceText("logs/run.log")).toBeNull();
      await second.release();
      await waitUntil(
        async () => (await m.workspaceText("logs/run.log")) === "part-1\npart-2\n",
        2500,
      );
    });
  });

  it.runIf(h.linux)(
    "BFS-17 AC15.2: The file saves after a holder that wrote nothing closes",
    async () => {
      await withMount(h, "ac15-2", { seed: { "logs/run.log": "seeded\n" } }, async (m) => {
        // The holder opens the file for writing and writes nothing; another process rewrites it.
        const holder = await holdOpen(m, "logs/run.log", "");
        await m.write("logs/run.log", "rewritten\n");
        await sleep(2500);
        expect(await m.workspaceText("logs/run.log")).toBe("seeded\n");
        await holder.release();
        await waitUntil(
          async () => (await m.workspaceText("logs/run.log")) === "rewritten\n",
          2500,
        );
      });
    },
  );

  describe("BFS-17 AC17: A rename does not expose a file that is still open", () => {
    const rows = [
      {
        n: 1,
        from: "out/app.js.tmp",
        moveFrom: "out/app.js.tmp",
        moveTo: "out/app.js",
        to: "out/app.js",
      },
      {
        n: 2,
        from: "build/run/log.txt",
        moveFrom: "build",
        moveTo: "dist",
        to: "dist/run/log.txt",
      },
    ];
    it.runIf(h.linux).each(rows)(
      "BFS-17 AC17.$n: rename $moveFrom to $moveTo while $from is open",
      async ({ n, from, moveFrom, moveTo, to }) => {
        await withMount(h, `ac17-${n}`, {}, async (m) => {
          const writer = await holdOpen(m, from, "half\n", "done\n");
          const mv = await m.h.sh('mv "$1/$2" "$1/$3"', m.env, [m.dir, moveFrom, moveTo]);
          expect(mv.code, mv.stderr).toBe(0);
          await sleep(2500);
          expect(await m.workspaceText(to)).toBeNull();
          expect(await m.workspaceText(from)).toBeNull();
          await writer.release();
          await waitUntil(async () => (await m.workspaceText(to)) === "half\ndone\n", 2500);
          expect(await m.workspaceText(from)).toBeNull();
        });
      },
    );

    it.runIf(h.linux)(
      "BFS-17 AC17.3: rename notes/a.txt to notes/b.txt while a tracked notes/a.txt is open",
      async () => {
        await withMount(h, "ac17-3", { seed: { "notes/a.txt": "hello\n" } }, async (m) => {
          const writer = await holdOpen(m, "notes/a.txt", "", "more\n");
          const mv = await m.h.sh('mv "$1/notes/a.txt" "$1/notes/b.txt"', m.env, [m.dir]);
          expect(mv.code, mv.stderr).toBe(0);
          await sleep(2500);
          // The workspace keeps the old path until the whole rename commits.
          expect(await m.workspaceText("notes/a.txt"), await m.daemonLog()).toBe("hello\n");
          expect(await m.workspaceText("notes/b.txt")).toBeNull();
          await writer.release();
          await waitUntil(
            async () => (await m.workspaceText("notes/b.txt")) === "hello\nmore\n",
            2500,
          );
          expect(await m.workspaceText("notes/a.txt")).toBeNull();
        });
      },
    );

    it.runIf(h.linux)(
      "BFS-17 AC17.5: a saved rename, then the file opens and moves again while a log stays open",
      async () => {
        await withMount(h, "ac17-5", { seed: { "notes/a.txt": "alpha\n" } }, async (m) => {
          const log = await holdOpen(m, "logs/run.log", "start\n");
          const mv1 = await m.h.sh('mv "$1/notes/a.txt" "$1/notes/b.txt"', m.env, [m.dir]);
          expect(mv1.code, mv1.stderr).toBe(0);
          await waitUntil(async () => (await m.workspaceText("notes/b.txt")) === "alpha\n", 5000);
          const writer = await holdOpen(m, "notes/b.txt", "", "more\n");
          const mv2 = await m.h.sh('mv "$1/notes/b.txt" "$1/notes/c.txt"', m.env, [m.dir]);
          expect(mv2.code, mv2.stderr).toBe(0);
          await sleep(2500);
          // The saved path stays until the whole rename commits.
          expect(await m.workspaceText("notes/b.txt"), await m.daemonLog()).toBe("alpha\n");
          await writer.release();
          await waitUntil(
            async () => (await m.workspaceText("notes/c.txt")) === "alpha\nmore\n",
            5000,
          );
          expect(await m.workspaceText("notes/b.txt")).toBeNull();
          await log.release();
        });
      },
    );

    it.runIf(h.linux)(
      "BFS-17 AC17.6: a closed edit, then a handle that writes nothing moves away and back",
      async () => {
        await withMount(
          h,
          "ac17-6",
          { seed: { "notes/a.txt": "base\n" }, mountFlags: ["--auto-sync-ms", "3000"] },
          async (m) => {
            await m.write("notes/a.txt", "local\n");
            const writer = await holdOpen(m, "notes/a.txt", "");
            const mv = await m.h.sh(
              'mv "$1/notes/a.txt" "$1/notes/b.txt" && mv "$1/notes/b.txt" "$1/notes/a.txt"',
              m.env,
              [m.dir],
            );
            expect(mv.code, mv.stderr).toBe(0);
            // The save after the quiet period holds notes/a.txt for the open handle.
            await sleep(4500);
            expect(await m.workspaceText("notes/a.txt"), await m.daemonLog()).toBe("base\n");
            // The close writes nothing, and still starts the save of the closed edit.
            await writer.release();
            await waitUntil(
              async () => (await m.workspaceText("notes/a.txt")) === "local\n",
              8000,
            ).catch(async () => {
              throw new Error(
                `workspace=${JSON.stringify(await m.workspaceText("notes/a.txt"))} status=${JSON.stringify((await m.cli("status", m.dir, "--json")).stdout)}\n${await m.daemonLog()}`,
              );
            });
          },
        );
      },
    );

    it.runIf(h.linux)(
      "BFS-17 AC17.4: rename notes to docs, then open docs/a.txt before the save",
      async () => {
        await withMount(
          h,
          "ac17-4",
          { seed: { "notes/a.txt": "hello\n" }, mountFlags: ["--auto-sync-ms", "3000"] },
          async (m) => {
            const mv = await m.h.sh('mv "$1/notes" "$1/docs"', m.env, [m.dir]);
            expect(mv.code, mv.stderr).toBe(0);
            // The file opens at its new path inside the quiet period, with no handle at the rename.
            const writer = await holdOpen(m, "docs/a.txt", "", "more\n");
            await sleep(4500);
            expect(await m.workspaceText("notes/a.txt"), await m.daemonLog()).toBe("hello\n");
            expect(await m.workspaceText("docs/a.txt")).toBeNull();
            await writer.release();
            await waitUntil(
              async () => (await m.workspaceText("docs/a.txt")) === "hello\nmore\n",
              5000,
            ).catch(async () => {
              throw new Error(
                `docs/a.txt=${JSON.stringify(await m.workspaceText("docs/a.txt"))} notes/a.txt=${JSON.stringify(await m.workspaceText("notes/a.txt"))} mount=${JSON.stringify(await m.read("docs/a.txt"))} pid=${await m.daemonPid()} ls=${JSON.stringify((await m.h.sh('ls -laR "$1"', m.env, [m.dir])).stdout)} status=${JSON.stringify((await m.cli("status", m.dir, "--json")).stdout)} req=${JSON.stringify(m.proxy.requests())}\n${await m.daemonLog()}`,
              );
            });
            expect(await m.workspaceText("notes/a.txt")).toBeNull();
          },
        );
      },
    );
  });

  describe("BFS-17 AC7: A conflicting remote commit keeps the local edit", () => {
    const rows: Array<{
      n: number;
      local: "change" | "create" | "delete";
      backup: string | null;
    }> = [
      { n: 1, local: "change", backup: "local" },
      { n: 2, local: "create", backup: "local" },
      { n: 3, local: "delete", backup: null },
    ];
    it.each(rows)("BFS-17 AC7.$n: the operator's $local meets a remote commit", async (row) => {
      const seed: Record<string, string> =
        row.local === "create" ? { "README.md": "# kernos\n" } : { "other/x.txt": "base" };
      await withMount(h, `ac7-${row.n}`, { seed }, async (m) => {
        if (row.local === "delete") {
          const rm = await m.h.sh('rm "$1/other/x.txt"', m.env, [m.dir]);
          expect(rm.code, rm.stderr).toBe(0);
        } else {
          await m.write("other/x.txt", "local");
        }
        const remote = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: `ac7-${row.n}` });
        await remote.writeFile("other/x.txt", "remote");
        await remote.commit("remote agent writes other/x.txt");
        await sleep(3000);

        expect(await m.read("other/x.txt"), await m.daemonLog()).toBe("remote");
        expect(await m.read("other/x.txt.brainfs-conflict")).toBe(row.backup);
        expect(await m.workspaceText("other/x.txt.brainfs-conflict")).toBeNull();
        expect(await m.workspaceText("other/x.txt")).toBe("remote");
      });
    });
  });

  it("BFS-17 AC7.4: the backup of a conflict survives an unmount and a mount", async () => {
    await withMount(h, "ac7-4", { seed: { "other/x.txt": "base" } }, async (m) => {
      await m.write("other/x.txt", "local");
      const remote = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac7-4" });
      await remote.writeFile("other/x.txt", "remote");
      await remote.commit("remote agent writes other/x.txt");
      await waitUntil(async () => (await m.read("other/x.txt.brainfs-conflict")) === "local", 5000);

      const un = await m.cli("unmount", m.dir);
      expect(un.code, un.stderr).toBe(0);
      await m.mount();
      const rt = await m.runtimeDir();
      const kept = await m.h.sh('cat "$1"/preserved-dirty-*/other/x.txt.brainfs-conflict', m.env, [
        rt,
      ]);
      expect(kept.stdout, await m.daemonLog()).toBe("local");
      expect(await m.workspaceText("other/x.txt.brainfs-conflict")).toBeNull();
    });
  });

  it("BFS-17 AC7.8: the backup of a conflict survives a rename of its directory and a remount", async () => {
    await withMount(h, "ac7-8", { seed: { "other/x.txt": "base" } }, async (m) => {
      await m.write("other/x.txt", "local");
      const remote = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac7-8" });
      await remote.writeFile("other/x.txt", "remote");
      await remote.commit("remote agent writes other/x.txt");
      await waitUntil(async () => (await m.read("other/x.txt.brainfs-conflict")) === "local", 5000);

      const mv = await m.h.sh('mv "$1/other" "$1/docs"', m.env, [m.dir]);
      expect(mv.code, mv.stderr).toBe(0);
      // The save of the rename ends with no changed file left but the backup.
      await waitUntil(async () => (await m.workspaceText("docs/x.txt")) === "remote", 8000);
      await sleep(1500);

      const un = await m.cli("unmount", m.dir);
      expect(un.code, un.stderr).toBe(0);
      await m.mount();
      const rt = await m.runtimeDir();
      const kept = await m.h.sh('cat "$1"/preserved-dirty-*/docs/x.txt.brainfs-conflict', m.env, [
        rt,
      ]);
      expect(kept.stdout, await m.daemonLog()).toBe("local");
      expect(await m.workspaceText("docs/x.txt.brainfs-conflict")).toBeNull();
    });
  });

  it("BFS-17 AC7.5: a remote commit during the conflict resolution wins over its snapshot", async () => {
    await withMount(h, "ac7-5", { seed: { "other/x.txt": "base" } }, async (m) => {
      const head = async () =>
        (JSON.parse((await m.cli("status", m.dir, "--json")).stdout) as { headCommitId: number })
          .headCommitId;
      // Download the file first: then the only blob download of the save is the conflict
      // branch's fetch of the remote version.
      expect(await m.read("other/x.txt")).toBe("base");
      m.proxy.holdRequests("/v1/blobs/");
      await m.write("other/x.txt", "local");
      const first = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac7-5-1" });
      await first.writeFile("other/x.txt", "remote-1");
      await first.commit("remote agent writes other/x.txt");
      await waitUntil(() => m.proxy.heldCount > 0, 8000);

      const second = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac7-5-2" });
      await second.writeFile("other/x.txt", "remote-2");
      const out = await second.commit("remote agent writes other/x.txt again");
      await waitUntil(async () => (await head()) === out.commitId, 8000);
      m.proxy.releaseHeld();

      await waitUntil(async () => (await m.read("other/x.txt")) === "remote-2", 8000);
      expect(await m.read("other/x.txt.brainfs-conflict"), await m.daemonLog()).toBe("local");
      expect(await m.workspaceText("other/x.txt")).toBe("remote-2");
    });
  });

  it("BFS-17 AC7.6: a late catch-up reply never rolls back a newer remote commit", async () => {
    await withMount(h, "ac7-6", { seed: { "other/y.txt": "v0" } }, async (m) => {
      expect(await m.read("other/y.txt")).toBe("v0");
      // The event stream and the save's tree reply wait in the proxy.
      m.proxy.holdResponses("/v1/events");
      m.proxy.holdResponses("/v1/tree");
      const first = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac7-6-1" });
      await first.writeFile("other/y.txt", "v1");
      await first.commit("remote agent writes other/y.txt v1");
      await m.write("a.txt", "a\n");
      // The save's catch-up asked for the tree; its reply holds v1.
      await waitUntil(() => m.proxy.heldResponses("/v1/tree") > 0, 8000);

      const second = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac7-6-2" });
      await second.writeFile("other/y.txt", "v2");
      await second.commit("remote agent writes other/y.txt v2");
      m.proxy.releaseResponses("/v1/events");
      await waitUntil(async () => (await m.read("other/y.txt")) === "v2", 8000).catch(async () => {
        throw new Error(
          `mount=${JSON.stringify(await m.read("other/y.txt"))} workspace=${JSON.stringify(await m.workspaceText("other/y.txt"))} status=${JSON.stringify((await m.cli("status", m.dir, "--json")).stdout)} req=${JSON.stringify(m.proxy.requests())}\n${await m.daemonLog()}`,
        );
      });

      m.proxy.releaseResponses("/v1/tree");
      await waitUntil(async () => (await m.workspaceText("a.txt")) === "a\n", 8000);
      await sleep(1500);
      expect(await m.read("other/y.txt"), await m.daemonLog()).toBe("v2");
    });
  });

  it("BFS-17 AC7.7: a stream of remote commits does not stop a save", async () => {
    await withMount(h, "ac7-7", { seed: { "other/s.txt": "s0" } }, async (m) => {
      const head = async () =>
        (JSON.parse((await m.cli("status", m.dir, "--json")).stdout) as { headCommitId: number })
          .headCommitId;
      const remote = async (turnId: string, text: string) => {
        const turn = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId });
        await turn.writeFile("other/s.txt", text);
        return (await turn.commit(`remote agent writes other/s.txt ${text}`)).commitId;
      };
      m.proxy.holdResponses("/v1/events");
      m.proxy.holdRequests("/v1/tree");
      m.proxy.holdResponses("/v1/tree", { onlyNewRequests: true });
      await m.write("a.txt", "a\n");
      // Each try of the save gets a tree reply with a commit in it, and a newer commit is
      // applied from the event stream before that reply arrives.
      const saved = async () => (await m.workspaceText("a.txt")) === "a\n";
      let last = "s0";
      for (let i = 1; i <= 6; i++) {
        await waitUntil(async () => m.proxy.heldCount > 0 || (await saved()), 8000).catch(
          async () => {
            throw new Error(
              `cycle ${i}: no held tree request\n${JSON.stringify(m.proxy.requests())}\n${await m.daemonLog()}`,
            );
          },
        );
        if (m.proxy.heldCount === 0) {
          break;
        }
        await remote(`ac7-7-${i}a`, `s${i}a`);
        m.proxy.releaseHeld();
        await waitUntil(() => m.proxy.heldResponses("/v1/tree") > 0, 8000);
        const newest = await remote(`ac7-7-${i}b`, `s${i}b`);
        last = `s${i}b`;
        m.proxy.releaseResponses("/v1/events");
        await waitUntil(async () => (await head()) === newest, 8000);
        m.proxy.holdResponses("/v1/events");
        m.proxy.holdRequests("/v1/tree");
        m.proxy.releaseResponses("/v1/tree");
        m.proxy.holdResponses("/v1/tree", { onlyNewRequests: true });
      }
      await waitUntil(saved, 3000).catch(async () => {
        throw new Error(`a.txt not saved during the stream\n${await m.daemonLog()}`);
      });
      m.proxy.releaseHeld();
      m.proxy.releaseResponses("/v1/tree");
      m.proxy.releaseResponses("/v1/events");
      await waitUntil(async () => (await m.read("other/s.txt")) === last, 8000);
    });
  });

  it.runIf(h.linux)(
    "BFS-17 AC15.3: a late tree reply after the last close never rolls back a newer remote commit",
    async () => {
      await withMount(h, "ac15-3", { seed: { "other/z.txt": "v0" } }, async (m) => {
        expect(await m.read("other/z.txt")).toBe("v0");
        // A remote commit to an open file waits for the close; the close fetches the tree.
        const holder = await holdOpen(m, "other/z.txt", "");
        const first = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac15-3-1" });
        await first.writeFile("other/z.txt", "v1");
        await first.commit("remote agent writes other/z.txt v1");
        await sleep(1000);
        expect(await m.read("other/z.txt")).toBe("v0");
        m.proxy.holdResponses("/v1/tree");
        await holder.release();
        await waitUntil(() => m.proxy.heldResponses("/v1/tree") > 0, 8000);

        const second = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac15-3-2" });
        await second.writeFile("other/z.txt", "v2");
        await second.commit("remote agent writes other/z.txt v2");
        await waitUntil(async () => (await m.read("other/z.txt")) === "v2", 8000);

        m.proxy.releaseResponses("/v1/tree");
        await sleep(1500);
        expect(await m.read("other/z.txt"), await m.daemonLog()).toBe("v2");
      });
    },
  );

  it.runIf(h.linux)(
    "BFS-17 AC15.4: the remote version waiting for the last close applies after raced tree replies",
    async () => {
      await withMount(h, "ac15-4", { seed: { "other/z.txt": "v0" } }, async (m) => {
        const head = async () =>
          (JSON.parse((await m.cli("status", m.dir, "--json")).stdout) as { headCommitId: number })
            .headCommitId;
        expect(await m.read("other/z.txt")).toBe("v0");
        const holder = await holdOpen(m, "other/z.txt", "");
        const first = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac15-4-1" });
        await first.writeFile("other/z.txt", "v1");
        await first.commit("remote agent writes other/z.txt v1");
        await sleep(1000);
        expect(await m.read("other/z.txt")).toBe("v0");
        m.proxy.holdResponses("/v1/tree");
        await holder.release();
        // Each tree reply of the close waits until a commit of another path moves the head past it.
        for (let i = 1; i <= 5; i++) {
          await waitUntil(() => m.proxy.heldResponses("/v1/tree") > 0, 8000).catch(async () => {
            throw new Error(`cycle ${i}: no held tree reply\n${await m.daemonLog()}`);
          });
          const turn = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: `ac15-4-o${i}` });
          await turn.writeFile(`other/o${i}.txt`, `o${i}`);
          const out = await turn.commit(`remote agent writes other/o${i}.txt`);
          await waitUntil(async () => (await head()) === out.commitId, 8000);
          m.proxy.releaseResponses("/v1/tree");
          m.proxy.holdResponses("/v1/tree", { onlyNewRequests: true });
        }
        m.proxy.releaseResponses("/v1/tree");
        await waitUntil(async () => (await m.read("other/z.txt")) === "v1", 5000).catch(
          async () => {
            throw new Error(`other/z.txt stays v0\n${await m.daemonLog()}`);
          },
        );
      });
    },
  );

  it("BFS-17 AC20: a remote commit that the mount applies starts no save", async () => {
    await withMount(h, "ac20", {}, async (m) => {
      await sleep(500);
      m.proxy.resetCounts();
      const remote = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac20" });
      await remote.writeFile("other/r.txt", "remote\n");
      const out = await remote.commit("remote agent writes other/r.txt");
      await waitUntil(async () => (await m.read("other/r.txt")) === "remote\n", 5000);
      await sleep(3000);
      expect(m.proxy.requestCount("/v1/commits"), JSON.stringify(m.proxy.requests())).toBe(0);
      expect(await m.head()).toBe(out.commitId);
    });
  });

  it.runIf(h.linux)("BFS-17 AC18: A conflict waits for the open writer", async () => {
    await withMount(h, "ac18", { seed: { "other/x.txt": "base\n" } }, async (m) => {
      const writer = await holdOpen(m, "other/x.txt", "local-1\n", "local-2\n", true);
      const remote = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac18" });
      await remote.writeFile("other/x.txt", "remote\n");
      await remote.commit("remote agent writes other/x.txt");
      await sleep(1500);
      // The open file is never replaced while its writer holds it.
      expect(await m.read("other/x.txt")).toBe("local-1\n");
      await writer.release();
      await sleep(3000);
      expect(await m.read("other/x.txt.brainfs-conflict"), await m.daemonLog()).toBe(
        "local-1\nlocal-2\n",
      );
      expect(await m.read("other/x.txt")).toBe("remote\n");
      expect(await m.workspaceText("other/x.txt")).toBe("remote\n");
    });
  });

  it.runIf(h.linux)(
    "BFS-17 AC18.2: A conflict resolves after a holder that wrote nothing closes",
    async () => {
      await withMount(h, "ac18-2", { seed: { "other/x.txt": "base\n" } }, async (m) => {
        const holder = await holdOpen(m, "other/x.txt", "");
        await m.write("other/x.txt", "local\n");
        const remote = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ac18-2" });
        await remote.writeFile("other/x.txt", "remote\n");
        await remote.commit("remote agent writes other/x.txt");
        await sleep(1500);
        expect(await m.read("other/x.txt")).toBe("local\n");
        await holder.release();
        await sleep(3000);
        expect(await m.read("other/x.txt.brainfs-conflict"), await m.daemonLog()).toBe("local\n");
        expect(await m.read("other/x.txt")).toBe("remote\n");
        expect(await m.workspaceText("other/x.txt")).toBe("remote\n");
      });
    },
  );

  it("BFS-17 AC10: Flush right after a write saves at once and only once", async () => {
    await withMount(h, "ac10", {}, async (m) => {
      const before = await m.head();
      const res = await m.h.sh(
        'printf "now\\n" > "$1/now.txt" && exec "$2" flush "$1" --json',
        m.env,
        [m.dir, m.h.brainfsBin],
      );
      expect(res.code, res.stderr).toBe(0);
      const flushed = JSON.parse(res.stdout) as { ok: boolean; headCommitId: number };
      expect(flushed.ok).toBe(true);
      expect(flushed.headCommitId).toBe(before + 1);
      expect(await m.head()).toBe(flushed.headCommitId);
      expect(await m.workspaceText("now.txt")).toBe("now\n");
      await sleep(3000);
      expect(await m.head()).toBe(flushed.headCommitId);
    });
  });

  it("BFS-17 AC11: A failed background save shows in status", async () => {
    await withMount(h, "ac11", {}, async (m) => {
      m.proxy.failWith503();
      await m.write("offline.txt", "offline\n");
      await sleep(3000);
      const st = await m.status();
      expect(st.autoSyncMs).toBe(1000);
      expect(st.dirtyFiles).toBe(1);
      expect(st.lastAutoSyncError).not.toBeNull();
    });
  });

  it("BFS-17 AC16: A failed background save recovers on its own", async () => {
    await withMount(h, "ac16", {}, async (m) => {
      m.proxy.failWith503();
      await m.write("offline.txt", "offline\n");
      await waitUntil(async () => (await m.status()).lastAutoSyncError !== null, 5000);
      await sleep(1500);
      m.proxy.resume();
      await waitUntil(async () => (await m.workspaceText("offline.txt")) === "offline\n", 20_000);
      await waitUntil(async () => {
        const st = await m.status();
        return st.dirtyFiles === 0 && st.lastAutoSyncError === null;
      }, 3000);
    });
  });

  describe("BFS-17 AC13: Only the token's workspace receives the save", () => {
    it.each([
      { n: 1, reader: "kernos" },
      { n: 2, reader: "rival" },
    ])("BFS-17 AC13.$n: a host handle for $reader", async ({ n, reader }) => {
      const rivalWs = `rival-ac13-${randomUUID().slice(0, 6)}`;
      const rival = await BrainFs.open({ workspaceId: rivalWs, databaseUrl });
      const seed = rival.beginTurn({ sessionId: "seed", turnId: "t1" });
      await seed.writeFile("README.md", "# rival\n");
      await seed.commit("seed rival");
      const rivalHead = (await rival.stat()).headCommitId;

      await withMount(h, `ac13-${n}`, {}, async (m) => {
        await m.write("secret/plan.md", "kernos plan\n");
        await sleep(2500);
        if (reader === "kernos") {
          expect(await m.workspaceText("secret/plan.md")).toBe("kernos plan\n");
        } else {
          expect(await rival.statFile("secret/plan.md")).toBeNull();
        }
        expect((await rival.stat()).headCommitId).toBe(rivalHead);
      });
    });
  });

  it("BFS-17 AC14: The race-window checks hold with background saves off", async () => {
    await withMount(
      h,
      "ac14",
      {
        seed: { "other/untouched.txt": "never-opened-at-all\n" },
        mountFlags: ["--auto-sync-ms", "0"],
      },
      async (m) => {
        await m.write("other/untouched.txt", "local-unflushed-edit-keep-me\n");
        const remote = m.hostFs.beginTurn({ sessionId: "remote-agent", turnId: "mv" });
        await remote.renameFile("other/untouched.txt", "other/moved.txt");
        await remote.commit("remote agent moves other/untouched.txt");
        await sleep(1500);
        const res = await m.cli("flush", m.dir);
        expect(res.code, res.stderr).toBe(0);
        expect(await m.read("other/untouched.txt")).toBe("local-unflushed-edit-keep-me\n");
        expect(await m.workspaceText("other/untouched.txt")).toBe("local-unflushed-edit-keep-me\n");
        expect(await m.workspaceText("other/moved.txt")).toBe("never-opened-at-all\n");
      },
    );
  });

  it("BFS-17 AC19: SIGTERM during a background save keeps one copy and no stale state", async () => {
    await withMount(h, "ac19", {}, async (m) => {
      const before = await m.head();
      m.proxy.holdRequests("/v1/blobs/");
      const res = await m.h.sh('head -c 2200000 /dev/zero | tr "\\000" z > "$1/big.bin"', m.env, [
        m.dir,
      ]);
      expect(res.code, res.stderr).toBe(0);
      await waitUntil(() => m.proxy.heldCount > 0, 5000);

      const pid = await m.daemonPid();
      expect(pid).not.toBeNull();
      await m.h.sh('kill -TERM "$1"', m.env, [String(pid)]);
      await sleep(500);
      m.proxy.releaseHeld();
      await waitUntil(async () => (await m.daemonPid()) === null, 15_000);

      expect(await m.hostFs.statFile("big.bin"), await m.daemonLog()).not.toBeNull();
      const big = await m.hostFs.readFile("big.bin");
      expect(big.length).toBe(2_200_000);
      const revs = await m.hostFs.fileHistory("big.bin", 10);
      expect(revs).toHaveLength(1);
      expect(revs[0]?.message).toBe("auto-sync");
      expect(revs[0]?.commitId).toBeGreaterThan(before);
      expect(await m.head()).toBe(revs[0]?.commitId);

      await m.mount();
      const listing = await m.h.sh('ls -1 "$1"', m.env, [await m.runtimeDir()]);
      expect(listing.stdout).not.toContain("preserved-dirty-");
    });
  });

  it.runIf(h.linux)(
    "BFS-17 AC22.2: A projection that a process holds open is sent only after the close",
    async () => {
      const writes: string[] = [];
      const projections: ProjectionRegistration[] = [
        {
          kind: "provider",
          prefix: "/.tools",
          writable: true,
          list: () => [
            {
              path: "/.tools/notes.md",
              byteSize: 12,
              mode: 0o644,
              writable: true,
              executable: false,
            },
          ],
          read: () => Buffer.from("tool notes!\n"),
          write: (_path: string, content: Buffer) => {
            writes.push(content.toString("utf8"));
          },
        },
      ];
      await withMount(h, "ac22-2", { projections }, async (m) => {
        expect(await m.read(".tools/notes.md")).toBe("tool notes!\n");
        const writer = await holdOpen(m, ".tools/notes.md", "part", "-done", true);
        const head = await m.head();
        await m.write("other/f.txt", "f\n");
        await waitUntil(async () => (await m.head()) > head, 5000);
        expect(writes).toEqual([]);
        await writer.release();
        await waitUntil(async () => writes.length > 0, 5000);
        expect(writes).toEqual(["part-done"]);
      });
    },
  );

  it("BFS-17 AC22: Unchanged projections are not written again", async () => {
    let hostWrites = 0;
    const projections: ProjectionRegistration[] = [
      {
        kind: "provider",
        prefix: "/.tools",
        writable: true,
        list: () => [
          {
            path: "/.tools/notes.md",
            byteSize: 12,
            mode: 0o644,
            writable: true,
            executable: false,
          },
        ],
        read: () => Buffer.from("tool notes!\n"),
        write: () => {
          hostWrites += 1;
        },
      },
    ];
    await withMount(h, "ac22", { projections }, async (m) => {
      expect(await m.read(".tools/notes.md")).toBe("tool notes!\n");
      m.proxy.resetCounts();
      hostWrites = 0;
      for (let i = 1; i <= 3; i++) {
        const head = await m.head();
        await m.write(`other/f${i}.txt`, `f${i}\n`);
        await waitUntil(async () => (await m.head()) > head, 3000);
      }
      expect(m.proxy.requestCount("/v1/projections/write")).toBe(0);
      expect(hostWrites).toBe(0);
    });
  });
});

describe("BFS-44 the mount save tests end with fsck", () => {
  it("BFS-44 AC16.3: fsck runs on every workspace that mount-auto-save.test.ts keeps", async () => {
    if (!databaseUrl) throw new Error("the file's database did not start");
    const { checked, failures } = await fsckEveryWorkspace(databaseUrl);
    expect(checked.length).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  }, 300_000);
});
