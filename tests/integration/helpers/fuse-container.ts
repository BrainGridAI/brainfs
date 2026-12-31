import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BrainFs, type ProjectionRegistration } from "@braingrid/brainfs";
import { createGatewayHandler, mintGatewayToken } from "@braingrid/brainfs/gateway";
import { PausableTcpProxy } from "./pausable-tcp-proxy.js";
import { DOCKER_ENV, removeContainer } from "./postgres-container.js";

// BFS-17, moved by BFS-51: the kernel mount harnesses (Linux FUSE3 in a container, macOS NFSv3 on
// the host) and a mounted workspace with its gateway and pausable proxy. Used by
// mount-auto-save.test.ts, posix.test.ts, mount-posix-flags.test.ts and mount-schedules.test.ts.

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
// BRAINFS_TEST_TARGET_DIR points the binaries to another cargo target directory, for example one
// that a fix proof shares between the checkouts it builds.
export const TARGET_DIR = process.env.BRAINFS_TEST_TARGET_DIR ?? join(REPO_ROOT, "target");
export const LINUX_TRIPLE =
  process.arch === "arm64" ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl";
export const LOCAL_BRAINFS_BIN = join(TARGET_DIR, "debug/brainfs");
export const LINUX_BRAINFS_BIN =
  process.env.BRAINFS_LINUX_BIN ?? join(TARGET_DIR, LINUX_TRIPLE, "debug/brainfs");
export const LINUX_IMAGE = "alpine:3.20";
export const SECRET = "bfs17-auto-save-signing-secret-0123456789";

export interface ShResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitUntil(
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

export function run(
  file: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs = 60_000,
): Promise<ShResult> {
  return new Promise((resolveRun) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: timeoutMs, env, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code =
          err === null ? 0 : typeof err.code === "number" ? err.code : err.killed ? 137 : 1;
        resolveRun({ code, stdout, stderr });
      },
    );
  });
}

/** Runs a cargo build of this checkout into TARGET_DIR and throws on a failure. */
export function cargoBuild(args: string[]): Promise<void> {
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

let databaseUrl = "";

/** The database every MountedWorkspace of this file opens. */
export function setMountDatabase(url: string): void {
  databaseUrl = url;
}

/** Where a mount runs: a Linux container with FUSE3, or the macOS host with NFSv3. */
export interface Harness {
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
  sh(
    script: string,
    env: Record<string, string>,
    args?: string[],
    timeoutMs?: number,
  ): Promise<ShResult>;
  /** Start `sh -c script sh ...args` in the background and return at once. */
  shDetached(script: string, env: Record<string, string>, args?: string[]): Promise<void>;
  removeDir(dir: string): Promise<void>;
}

export class LinuxFuseHarness implements Harness {
  readonly label = "Linux FUSE3";
  readonly linux = true;
  readonly brainfsBin = "/usr/local/bin/brainfs";
  readonly gatewayHost = "host.docker.internal";
  private containerId = "";

  /**
   * `image` replaces alpine (BFS-51: the POSIX image of tests/integration/posix); `dockerArgs`
   * adds `docker run` flags, such as a tmpfs.
   */
  constructor(private readonly opts: { image?: string; dockerArgs?: string[] } = {}) {}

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
        ...(this.opts.dockerArgs ?? []),
        this.opts.image ?? LINUX_IMAGE,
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

  sh(
    script: string,
    env: Record<string, string>,
    args: string[] = [],
    timeoutMs?: number,
  ): Promise<ShResult> {
    return run(
      "docker",
      ["exec", ...this.execArgs(env), this.containerId, "sh", "-c", script, "sh", ...args],
      DOCKER_ENV,
      timeoutMs,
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

export class MacNfsHarness implements Harness {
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

  sh(
    script: string,
    env: Record<string, string>,
    args: string[] = [],
    timeoutMs?: number,
  ): Promise<ShResult> {
    return run("/bin/sh", ["-c", script, "sh", ...args], env, timeoutMs);
  }

  async shDetached(): Promise<void> {
    throw new Error("open-writer scenarios run on Linux FUSE3 only");
  }

  async removeDir(): Promise<void> {
    // the parent directory is removed in stop()
  }
}

/** One mounted workspace with its gateway, proxy and host handle. */
export class MountedWorkspace {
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
export async function withMount(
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
export async function holdOpen(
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

/** BFS-51 K3: the directory of the POSIX image (pjdfstest, fsx, the renameat2 helper). */
export const POSIX_DIR = join(REPO_ROOT, "tests/integration/posix");

/**
 * Builds the POSIX image once per content: the tag is a digest of its build files, so a change
 * of the Dockerfile or a helper builds a new image and an unchanged one is reused.
 */
export async function ensurePosixImage(): Promise<string> {
  const digest = createHash("sha256");
  for (const name of ["Dockerfile", "fsx-config.h", "renameat2.c"]) {
    digest.update(name).update(readFileSync(join(POSIX_DIR, name)));
  }
  const tag = `brainfs-posix:${digest.digest("hex").slice(0, 12)}`;
  const seen = await run("docker", ["image", "inspect", tag], DOCKER_ENV);
  if (seen.code === 0) return tag;
  const built = await run("docker", ["build", "-q", "-t", tag, POSIX_DIR], DOCKER_ENV, 1_800_000);
  if (built.code !== 0) throw new Error(`docker build of ${tag} failed: ${built.stderr}`);
  return tag;
}
