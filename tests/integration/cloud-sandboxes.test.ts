import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  readFile as readFileAsync,
  stat as statAsync,
  writeFile as writeFileAsync,
} from "node:fs/promises";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { BrainFs } from "@braingrid/brainfs";
import { createGatewayHandler, mintGatewayToken } from "@braingrid/brainfs/gateway";
import { Sandbox as VercelSandbox, Snapshot as VercelSnapshot } from "@vercel/sandbox";
import { ModalClient } from "modal";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { modalSandboxBackend } from "./helpers/modal-sandbox-backend.js";
import { PausableTcpProxy } from "./helpers/pausable-tcp-proxy.js";
import {
  DOCKER_ENV,
  dropTestDatabase,
  removeContainer,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const LOCAL_BRAINFS_BIN = join(REPO_ROOT, "target/debug/brainfs");
const LINUX_MUSL_BRAINFS_BIN = join(REPO_ROOT, "target/x86_64-unknown-linux-musl/release/brainfs");

/**
 * The check run runs this file as one unit for each flow (scripts/check-units.mjs, the e2e:<flow>
 * units). BRAINFS_E2E_FLOW names the flow of the unit; unset, every flow runs. Every test of the
 * file belongs to one flow: tests/unit/check-units.test.ts holds it. The flows live-vercel,
 * live-modal and bench-live run in a release run only.
 */
const E2E_FLOWS = [
  "local-cli",
  "sync-fallback",
  "suspend-resume",
  "live-vercel",
  "live-modal",
  "bench",
  "bench-live",
] as const;
const E2E_FLOW = process.env.BRAINFS_E2E_FLOW ?? "";
if (E2E_FLOW !== "" && !(E2E_FLOWS as readonly string[]).includes(E2E_FLOW)) {
  throw new Error(`BRAINFS_E2E_FLOW=${E2E_FLOW} names no flow; the flows: ${E2E_FLOWS.join(", ")}`);
}
function inFlow(flow: (typeof E2E_FLOWS)[number]): boolean {
  return E2E_FLOW === "" || E2E_FLOW === flow;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  intervalMs = 150,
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

function directoryContainsSubstring(rootDir: string, needle: string): boolean {
  if (!existsSync(rootDir)) {
    return false;
  }
  for (const name of readdirSync(rootDir)) {
    const full = join(rootDir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (directoryContainsSubstring(full, needle)) {
        return true;
      }
    } else if (st.isFile() && st.size <= 10 * 1024 * 1024) {
      try {
        const content = readFileSync(full, "utf8");
        if (content.includes(needle)) {
          return true;
        }
      } catch {
        // ignore binary/socket read errors
      }
    }
  }
  return false;
}

function mountRuntimeDirFor(mountpoint: string): string {
  const canonical = existsSync(mountpoint)
    ? execFileSync("realpath", [mountpoint], { encoding: "utf8" }).trim()
    : mountpoint;
  const hash16 = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return join(tmpdir(), `brainfs-mnt-${hash16}`);
}

const execFileAsync = promisify(execFile);

function runCli(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): string {
  return execFileSync(LOCAL_BRAINFS_BIN, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    env: opts.env ?? {
      PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: homedir(),
      TMPDIR: tmpdir(),
    },
  });
}

async function runCliAsync(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<string> {
  const { stdout } = await execFileAsync(LOCAL_BRAINFS_BIN, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: opts.env ?? {
      PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: homedir(),
      TMPDIR: tmpdir(),
    },
  });
  return stdout;
}

async function resolveVercelCredentials(): Promise<{
  token?: string;
  teamId?: string;
  projectId?: string;
}> {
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
    const linked = JSON.parse(readFileSync(linkedPath, "utf8")) as {
      orgId?: string;
      projectId?: string;
    };
    teamId ||= linked.orgId || "";
    projectId ||= linked.projectId || "";
  }
  for (const dir of cliDirs) {
    if (!token && existsSync(join(dir, "auth.json"))) {
      const parsed = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) as {
        token?: string;
      };
      token = parsed.token || "";
    }
    if (!teamId && existsSync(join(dir, "config.json"))) {
      const parsed = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as {
        currentTeam?: string;
      };
      teamId = parsed.currentTeam || "";
    }
  }
  if (!token) {
    throw new Error("Missing Vercel token in VERCEL_TOKEN and Vercel CLI auth.json");
  }
  if (teamId && !projectId) {
    const res = await fetch(
      `https://api.vercel.com/v9/projects/vercel-sandbox-default-project?teamId=${encodeURIComponent(teamId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (res.ok) {
      const body = (await res.json()) as { id?: string };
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

function resolveModalClient(): ModalClient {
  if (process.env.MODAL_TOKEN_ID && process.env.MODAL_TOKEN_SECRET) {
    return new ModalClient({
      tokenId: process.env.MODAL_TOKEN_ID,
      tokenSecret: process.env.MODAL_TOKEN_SECRET,
    });
  }
  const modalTomlPath = join(homedir(), ".modal.toml");
  if (existsSync(modalTomlPath)) {
    const raw = readFileSync(modalTomlPath, "utf8");
    const sectionBlocks = raw.split(/\n(?=\[)/g);
    const wantedProfile = process.env.MODAL_PROFILE ? `[${process.env.MODAL_PROFILE}]` : "";
    if (wantedProfile) {
      const explicitBlock = sectionBlocks.find((b) => b.trimStart().startsWith(wantedProfile));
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
    const chosen =
      sectionBlocks.find((b) => /\bactive\s*=\s*true\b/.test(b)) ?? sectionBlocks[0] ?? "";
    const idMatch = chosen.match(/token_id\s*=\s*"([^"]+)"/);
    const secretMatch = chosen.match(/token_secret\s*=\s*"([^"]+)"/);
    if (idMatch?.[1] && secretMatch?.[1]) {
      return new ModalClient({
        tokenId: idMatch[1],
        tokenSecret: secretMatch[1],
      });
    }
  }
  return new ModalClient();
}

async function startNgrokHttpsTunnel(localPort: number): Promise<{
  url: string;
  stop: () => Promise<void>;
}> {
  const proc: ChildProcess = spawn(
    "/opt/homebrew/bin/ngrok",
    ["http", String(localPort), "--log=stdout", "--log-format=json"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      },
    },
  );

  let publicUrl: string | null = null;
  let logs = "";

  proc.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    logs += text;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { url?: string; msg?: string };
        if (typeof entry.url === "string" && entry.url.startsWith("https://")) {
          publicUrl = entry.url;
        }
      } catch {
        // ignore non-json log line
      }
    }
  });
  proc.stderr?.on("data", (chunk: Buffer) => {
    logs += chunk.toString("utf8");
  });

  const stop = async (): Promise<void> => {
    if (proc.exitCode !== null || proc.killed) return;
    await new Promise<void>((resolveExit) => {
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

  try {
    await waitUntil(() => publicUrl !== null, 20_000, 100);
  } catch (err) {
    await stop();
    throw new Error(`Failed to establish ngrok HTTPS tunnel: ${(err as Error).message}\n${logs}`);
  }

  if (!publicUrl) {
    await stop();
    throw new Error(`Failed to establish ngrok HTTPS tunnel\n${logs}`);
  }

  return { url: publicUrl, stop };
}

let databaseUrl = "";
let testDb: TestDatabase | null = null;

beforeAll(async () => {
  testDb = await startTestPostgresContainer();
  databaseUrl = testDb.url;
  runCli(["migrate", "--with-search", "--database-url", databaseUrl]);
});

afterAll(async () => {
  await dropTestDatabase(testDb);
});

describe("BrainFS CLI, POSIX mounts, sync fallback, and live cloud sandboxes", () => {
  it.runIf(inFlow("local-cli"))(
    "BFS-1 AC5: Rename-aware history and CLI inspection preserve revisions and hybrid search ranks workspace chunks",
    () => {
      const scratch = mkdtempSync(join(tmpdir(), "brainfs-ac5-"));
      try {
        const ws = `kernos-ac5-${randomUUID().slice(0, 6)}`;
        const rivalWs = `rival-ac5-${randomUUID().slice(0, 6)}`;

        const draftLocal = join(scratch, "draft.md");
        const finalLocal = join(scratch, "final.md");
        const rivalLocal = join(scratch, "rival.md");

        writeFileSync(draftLocal, "# Architecture Draft\nInitial consensus design v1.\n");
        writeFileSync(
          finalLocal,
          "# Architecture Final\nReciprocal rank fusion hybrid search consensus design v2.\n",
        );
        writeFileSync(
          rivalLocal,
          "# Rival Secret\nReciprocal rank fusion hybrid search consensus design v2.\n",
        );

        // Commit 1: draft.md
        const pushOut = JSON.parse(
          runCli([
            "push",
            draftLocal,
            "draft.md",
            "-m",
            "commit 1 draft",
            "--with-search",
            "--workspace",
            ws,
            "--database-url",
            databaseUrl,
          ]),
        ) as { commitId: number };

        // Commit 2: rename draft.md -> final.md with edited text + search index
        const mvOut = JSON.parse(
          runCli([
            "mv",
            "draft.md",
            "final.md",
            "--from-local",
            finalLocal,
            "-m",
            "commit 2 rename to final",
            "--with-search",
            "--workspace",
            ws,
            "--database-url",
            databaseUrl,
          ]),
        ) as { commitId: number };

        // Seed rival workspace with identical phrase to verify zero cross-workspace leakage
        runCli([
          "push",
          rivalLocal,
          "rival-secret.md",
          "--with-search",
          "--workspace",
          rivalWs,
          "--database-url",
          databaseUrl,
        ]);

        // 1. Rename-aware `brainfs log final.md`
        const revisions = JSON.parse(
          runCli(["log", "final.md", "--json", "--workspace", ws, "--database-url", databaseUrl]),
        ) as Array<{ commitId: number; path: string; op: string }>;
        expect(revisions.map((r) => r.path)).toContain("final.md");
        expect(revisions.map((r) => r.path)).toContain("draft.md");

        // 2. Virtual `.history/final.md`
        const virtualHistoryRaw = runCli([
          "cat",
          ".history/final.md",
          "--workspace",
          ws,
          "--database-url",
          databaseUrl,
        ]);
        expect(virtualHistoryRaw).toContain("final.md");
        expect(virtualHistoryRaw).toContain("draft.md");

        // 3. `brainfs diff`
        const diffEvents = JSON.parse(
          runCli([
            "diff",
            "0",
            String(mvOut.commitId),
            "--json",
            "--workspace",
            ws,
            "--database-url",
            databaseUrl,
          ]),
        ) as Array<{ commitId: number }>;
        expect(diffEvents.length).toBeGreaterThanOrEqual(2);

        // 4. Hybrid search (RRF K3 = 60) returns final.md and 0 chunks from "rival"
        const hits = JSON.parse(
          runCli([
            "search",
            "reciprocal rank fusion consensus",
            "--json",
            "--workspace",
            ws,
            "--database-url",
            databaseUrl,
          ]),
        ) as Array<{ path: string; score: number }>;
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0]?.path).toBe("final.md");
        expect(hits.every((h) => !h.path.includes("rival"))).toBe(true);

        // 5. `brainfs restore` to commit 1 restores original bytes in a new commit
        const restoreOut = JSON.parse(
          runCli([
            "restore",
            "final.md",
            "--commit",
            String(pushOut.commitId),
            "--json",
            "--workspace",
            ws,
            "--database-url",
            databaseUrl,
          ]),
        ) as { commitId: number };
        expect(restoreOut.commitId).toBeGreaterThan(mvOut.commitId);

        const restoredText = runCli([
          "cat",
          "final.md",
          "--workspace",
          ws,
          "--database-url",
          databaseUrl,
        ]);
        expect(restoredText).toBe("# Architecture Draft\nInitial consensus design v1.\n");
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.runIf(inFlow("local-cli"))(
    "BFS-1 AC13: Standalone brainfs serve and brainfs token mint interoperate with CLI workspace commands",
    async () => {
      const scratch = mkdtempSync(join(tmpdir(), "brainfs-ac13-"));
      const secret = "standalone-gateway-signing-secret-32b";
      const portProbe = createTcpServer();
      await new Promise<void>((r) => portProbe.listen(0, "127.0.0.1", () => r()));
      const port = (portProbe.address() as AddressInfo).port;
      await new Promise<void>((r) => portProbe.close(() => r()));

      const serveProc = spawn(
        LOCAL_BRAINFS_BIN,
        [
          "serve",
          "--listen",
          `127.0.0.1:${port}`,
          "--secret",
          secret,
          "--database-url",
          databaseUrl,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { PATH: `/usr/bin:/bin`, HOME: homedir(), TMPDIR: tmpdir() },
        },
      );

      try {
        const gatewayUrl = `http://127.0.0.1:${port}`;
        await waitUntil(async () => {
          try {
            const res = await fetch(`${gatewayUrl}/healthz`);
            return res.status === 200;
          } catch {
            return false;
          }
        }, 10_000);

        const ws = `kernos-ac13-${randomUUID().slice(0, 6)}`;
        const accessToken = runCli([
          "token",
          "mint",
          "--workspace",
          ws,
          "--secret",
          secret,
          "--database-url",
          databaseUrl,
        ]).trim();
        expect(accessToken.length).toBeGreaterThan(20);

        const localGuide = join(scratch, "guide.md");
        writeFileSync(localGuide, "# Standalone Gateway Guide\n");

        runCli([
          "push",
          localGuide,
          "docs/guide.md",
          "--gateway-url",
          gatewayUrl,
          "--token",
          accessToken,
        ]);

        const lsOutput = runCli(["ls", "--gateway-url", gatewayUrl, "--token", accessToken]);
        expect(lsOutput.trim().split("\n")).toContain("docs/guide.md");
      } finally {
        serveProc.kill("SIGTERM");
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.runIf(inFlow("local-cli"))(
    "BFS-1 AC10: Sandbox CLI executes a projected host tool through the Mount Gateway without holding host credentials",
    async () => {
      const hostSecret = "SECRET_API_KEY";
      const ws = `kernos-ac10-${randomUUID().slice(0, 6)}`;
      const secret = "gateway-ac10-signing-secret-0123456789";

      const hostFs = await BrainFs.open({
        workspaceId: ws,
        databaseUrl,
        projections: [
          {
            kind: "tool",
            prefix: "/.tools/lookup_ticket",
            description: "Look up an issue ticket on the host",
            inputSchema: {
              type: "object",
              properties: {
                id: { type: "string", description: "Issue identifier" },
              },
              required: ["id"],
            },
            invoke: (args) => {
              const verifiedSecret = hostSecret === "SECRET_API_KEY";
              return {
                status: "json",
                output: {
                  ticketId: args.id,
                  title: "Mount Gateway Secret-Zero Tooling",
                  hostAuthenticated: verifiedSecret,
                },
              };
            },
          },
        ],
      });

      const seedTurn = hostFs.beginTurn({ sessionId: "seed", turnId: "t1" });
      await seedTurn.writeFile("README.md", "# Kernos\n");
      await seedTurn.commit("seed");

      const gateway = createGatewayHandler({
        databaseUrl,
        signingSecret: secret,
        workspaces: [hostFs],
      });
      const server = await gateway.listen();
      const mountParent = mkdtempSync(join(tmpdir(), "brainfs-ac10-"));
      const workspaceMount = join(mountParent, "workspace");

      const minted = await mintGatewayToken({
        databaseUrl,
        signingSecret: secret,
        workspaceId: ws,
        sessionId: "sandbox-ac10",
      });

      const sandboxEnv: Record<string, string> = {
        PATH: `/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: mountParent,
        TMPDIR: tmpdir(),
        BRAINFS_GATEWAY_URL: server.url,
        BRAINFS_TOKEN: minted.accessToken,
        BRAINFS_REFRESH_TOKEN: minted.refreshToken,
      };

      try {
        await runCliAsync(["mount", "--daemon", workspaceMount], { env: sandboxEnv });

        const envKeysAndValues = Object.entries(sandboxEnv)
          .map(([k, v]) => `${k}=${v}`)
          .join("\n");
        expect(envKeysAndValues).not.toContain(hostSecret);

        const { stdout } = await execFileAsync(
          join(workspaceMount, ".tools/lookup_ticket"),
          ["--id", "BFS-1"],
          {
            cwd: workspaceMount,
            encoding: "utf8",
            timeout: 15_000,
            env: sandboxEnv,
          },
        );

        const parsed = JSON.parse(stdout.trim()) as {
          ticketId: string;
          hostAuthenticated: boolean;
        };
        expect(parsed.ticketId).toBe("BFS-1");
        expect(parsed.hostAuthenticated).toBe(true);
        expect(stdout).not.toContain(hostSecret);

        const runtimeCacheDir = mountRuntimeDirFor(workspaceMount);
        expect(directoryContainsSubstring(runtimeCacheDir, hostSecret)).toBe(false);
      } finally {
        try {
          await runCliAsync(["unmount", workspaceMount], { env: sandboxEnv });
        } catch {
          // ignore if already unmounted
        }
        server.close();
        rmSync(mountParent, { recursive: true, force: true });
      }
    },
  );

  it.runIf(inFlow("local-cli"))(
    "BFS-1 AC16: Real Git working tree operations and .brainfsignore work over a mounted workspace",
    async () => {
      const ws = `kernos-ac16-${randomUUID().slice(0, 6)}`;
      const secret = "gateway-ac16-signing-secret-0123456789";

      const hostFs = await BrainFs.open({ workspaceId: ws, databaseUrl });
      const seed = hostFs.beginTurn({ sessionId: "seed", turnId: "t1" });
      await seed.writeFile(".gitignore", "node_modules/\n");
      await seed.commit("seed gitignore");

      const gateway = createGatewayHandler({ databaseUrl, signingSecret: secret });
      const server = await gateway.listen();

      const minted = await mintGatewayToken({
        databaseUrl,
        signingSecret: secret,
        workspaceId: ws,
        sessionId: "sandbox-ac16",
      });

      const mountParent = mkdtempSync(join(tmpdir(), "brainfs-ac16-"));
      const mountDir = join(mountParent, "repo");
      const sandboxEnv: Record<string, string> = {
        PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: mountParent,
        TMPDIR: tmpdir(),
        BRAINFS_GATEWAY_URL: server.url,
        BRAINFS_TOKEN: minted.accessToken,
        BRAINFS_REFRESH_TOKEN: minted.refreshToken,
      };

      try {
        await runCliAsync(["mount", "--daemon", mountDir], { env: sandboxEnv });

        await execFileAsync("git", ["init"], { cwd: mountDir, env: sandboxEnv });
        await execFileAsync("git", ["config", "user.email", "agent@braingrid.ai"], {
          cwd: mountDir,
          env: sandboxEnv,
        });
        await execFileAsync("git", ["config", "user.name", "BrainFS Agent"], {
          cwd: mountDir,
          env: sandboxEnv,
        });

        await execFileAsync(
          "mkdir",
          ["-p", join(mountDir, "src"), join(mountDir, "node_modules/pkg")],
          {
            env: sandboxEnv,
          },
        );
        await writeFileAsync(join(mountDir, "src/app.ts"), "export const ready = true;\n");
        await writeFileAsync(join(mountDir, "node_modules/pkg/index.js"), "module.exports = 42;\n");

        await execFileAsync("git", ["add", "src/app.ts", ".gitignore"], {
          cwd: mountDir,
          env: sandboxEnv,
        });
        await execFileAsync("git", ["commit", "-m", "init"], { cwd: mountDir, env: sandboxEnv });

        await runCliAsync(["flush", mountDir], { env: sandboxEnv });

        const { stdout: gitStatus } = await execFileAsync("git", ["status", "--porcelain"], {
          cwd: mountDir,
          encoding: "utf8",
          env: sandboxEnv,
        });
        expect(gitStatus.trim()).toBe("");

        const files = await hostFs.listFiles();
        const paths = files.map((f) => f.path);
        expect(paths).toContain("src/app.ts");
        expect(paths).toContain(".git/HEAD");
        expect(paths.filter((p) => p.startsWith("node_modules/"))).toHaveLength(0);
      } finally {
        try {
          await runCliAsync(["unmount", mountDir], { env: sandboxEnv });
        } catch {
          // ignore
        }
        server.close();
        rmSync(mountParent, { recursive: true, force: true });
      }
    },
  );

  describe.runIf(inFlow("sync-fallback"))(
    "R9: Unprivileged sync --watch and mount --auto fallback",
    () => {
      async function verifyAutoFallback(probeOverride: "enoent" | "eperm"): Promise<void> {
        const ws = `kernos-ac17-${probeOverride}-${randomUUID().slice(0, 6)}`;
        const secret = "gateway-ac17-signing-secret-0123456789";

        const hostFs = await BrainFs.open({ workspaceId: ws, databaseUrl });
        const seed = hostFs.beginTurn({ sessionId: "seed", turnId: "t1" });
        await seed.writeFile("config.json", '{"mode":"initial"}\n');
        await seed.commit("seed config");

        const gateway = createGatewayHandler({
          databaseUrl,
          signingSecret: secret,
          workspaces: [hostFs],
        });
        const server = await gateway.listen();

        const minted = await mintGatewayToken({
          databaseUrl,
          signingSecret: secret,
          workspaceId: ws,
          sessionId: `s-${probeOverride}`,
        });

        const parentDir = mkdtempSync(join(tmpdir(), `brainfs-ac17-${probeOverride}-`));
        const syncDir = join(parentDir, "ws");
        const sandboxEnv: Record<string, string> = {
          PATH: `/usr/bin:/bin:/usr/sbin:/sbin`,
          HOME: parentDir,
          TMPDIR: tmpdir(),
          BRAINFS_GATEWAY_URL: server.url,
          BRAINFS_TOKEN: minted.accessToken,
          BRAINFS_REFRESH_TOKEN: minted.refreshToken,
        };

        try {
          runCli(["mount", "--auto", "--daemon", "--fuse-probe-override", probeOverride, syncDir], {
            env: sandboxEnv,
          });

          const st = JSON.parse(runCli(["status", syncDir, "--json"], { env: sandboxEnv })) as {
            backend: string;
          };
          expect(st.backend).toBe("sync-watch");

          writeFileSync(join(syncDir, "config.json"), '{"mode":"edited-locally"}\n');
          runCli(["flush", syncDir], { env: sandboxEnv });

          const committedConfig = await hostFs.readText("config.json");
          expect(committedConfig).toBe('{"mode":"edited-locally"}\n');

          const remoteTurn = hostFs.beginTurn({ sessionId: "host", turnId: "t2" });
          await remoteTurn.writeFile("remote.txt", "pushed-from-host-turn\n");
          await remoteTurn.commit("add remote.txt");

          await waitUntil(() => existsSync(join(syncDir, "remote.txt")), 8_000);
          expect(readFileSync(join(syncDir, "remote.txt"), "utf8")).toBe("pushed-from-host-turn\n");
        } finally {
          try {
            runCli(["unmount", syncDir], { env: sandboxEnv });
          } catch {
            // ignore
          }
          server.close();
          rmSync(parentDir, { recursive: true, force: true });
        }
      }

      it("BFS-1 AC17.1: ENOENT because /dev/fuse is absent", async () => {
        await verifyAutoFallback("enoent");
      });

      it("BFS-1 AC17.2: EPERM because CAP_SYS_ADMIN is dropped", async () => {
        await verifyAutoFallback("eperm");
      });

      it("Opus 5.5 Pass 5 H1: brainfs sync preserves offline local edits and pre-existing untracked files at startup", async () => {
        const ws = `kernos-p5-h1-${randomUUID().slice(0, 6)}`;
        const secret = "gateway-p5-h1-signing-secret-0123456789";

        const hostFs = await BrainFs.open({ workspaceId: ws, databaseUrl });
        const seed = hostFs.beginTurn({ sessionId: "seed", turnId: "t1" });
        await seed.writeFile("notes.md", "remote-v1\n");
        await seed.writeFile("collide.txt", "remote-collide-v1\n");
        await seed.commit("seed notes and collide");

        const gateway = createGatewayHandler({
          databaseUrl,
          signingSecret: secret,
          workspaces: [hostFs],
        });
        const server = await gateway.listen();
        const minted = await mintGatewayToken({
          databaseUrl,
          signingSecret: secret,
          workspaceId: ws,
          sessionId: "sync-p5-h1",
        });

        const parentDir = mkdtempSync(join(tmpdir(), "brainfs-p5-h1-"));
        const syncDir = join(parentDir, "ws1");
        const collideDir = join(parentDir, "ws2");
        const sandboxEnv: Record<string, string> = {
          PATH: `/usr/bin:/bin:/usr/sbin:/sbin`,
          HOME: parentDir,
          TMPDIR: tmpdir(),
          BRAINFS_GATEWAY_URL: server.url,
          BRAINFS_TOKEN: minted.accessToken,
          BRAINFS_REFRESH_TOKEN: minted.refreshToken,
        };

        try {
          // 1. Initial sync pulls notes.md ("remote-v1\n") and records sync_baseline.json
          runCli(["sync", syncDir], { env: sandboxEnv });
          expect(readFileSync(join(syncDir, "notes.md"), "utf8")).toBe("remote-v1\n");

          // 2. User edits notes.md offline while daemon is NOT running
          writeFileSync(join(syncDir, "notes.md"), "offline-local-edit-v2\n");

          // 3. Re-running `brainfs sync` MUST preserve local edit AND commit it upstream!
          runCli(["sync", syncDir], { env: sandboxEnv });
          expect(readFileSync(join(syncDir, "notes.md"), "utf8")).toBe("offline-local-edit-v2\n");
          expect(await hostFs.readText("notes.md")).toBe("offline-local-edit-v2\n");

          // 4. Pre-existing untracked local file colliding with remote path in a fresh directory
          // is NEVER clobbered silently; `sync --watch` preserves it as `.brainfs-conflict`!
          mkdirSync(collideDir, { recursive: true });
          writeFileSync(join(collideDir, "collide.txt"), "preexisting-local-untracked\n");
          runCli(["sync", "--watch", "--daemon", collideDir], { env: sandboxEnv });
          await waitUntil(
            () => existsSync(join(collideDir, "collide.txt.brainfs-conflict")),
            8_000,
          );
          expect(readFileSync(join(collideDir, "collide.txt.brainfs-conflict"), "utf8")).toBe(
            "preexisting-local-untracked\n",
          );
          expect(readFileSync(join(collideDir, "collide.txt"), "utf8")).toBe("remote-collide-v1\n");
        } finally {
          try {
            runCli(["unmount", collideDir], { env: sandboxEnv });
          } catch {
            // ignore
          }
          server.close();
          rmSync(parentDir, { recursive: true, force: true });
        }
      });

      it("Opus 5.5 Pass 7 H2: macOS mount and flush never delete or corrupt case-colliding remote files", async () => {
        const ws = `kernos-p7-h2-${randomUUID().slice(0, 6)}`;
        const secret = "gateway-p7-h2-signing-secret-0123456789";

        const hostFs = await BrainFs.open({ workspaceId: ws, databaseUrl });
        const seed = hostFs.beginTurn({ sessionId: "seed", turnId: "t1" });
        await seed.writeFile("Readme.md", "mixed-case-content-A\n");
        await seed.writeFile("README.md", "upper-case-content-B\n");
        await seed.writeFile("src/foo.txt", "lower-dir-foo\n");
        await seed.writeFile("SRC/bar.txt", "upper-dir-bar\n");
        await seed.commit("seed case-colliding files and dirs");

        const gateway = createGatewayHandler({
          databaseUrl,
          signingSecret: secret,
          workspaces: [hostFs],
        });
        const server = await gateway.listen();
        const minted = await mintGatewayToken({
          databaseUrl,
          signingSecret: secret,
          workspaceId: ws,
          sessionId: "mount-p7-h2",
        });

        const parentDir = mkdtempSync(join(tmpdir(), "brainfs-p7-h2-"));
        const mntDir = join(parentDir, "mnt");
        mkdirSync(mntDir, { recursive: true });
        const sandboxEnv: Record<string, string> = {
          PATH: `/usr/bin:/bin:/usr/sbin:/sbin`,
          HOME: parentDir,
          TMPDIR: tmpdir(),
          BRAINFS_GATEWAY_URL: server.url,
          BRAINFS_TOKEN: minted.accessToken,
          BRAINFS_REFRESH_TOKEN: minted.refreshToken,
        };

        try {
          await runCliAsync(["mount", "--auto", "--daemon", mntDir], { env: sandboxEnv });
          await runCliAsync(["flush", mntDir], { env: sandboxEnv });
          await runCliAsync(["unmount", mntDir], { env: sandboxEnv });

          // All 4 remote files MUST survive untouched with zero spurious deletes or renames!
          expect(await hostFs.readText("Readme.md")).toBe("mixed-case-content-A\n");
          expect(await hostFs.readText("README.md")).toBe("upper-case-content-B\n");
          expect(await hostFs.readText("src/foo.txt")).toBe("lower-dir-foo\n");
          expect(await hostFs.readText("SRC/bar.txt")).toBe("upper-dir-bar\n");
        } finally {
          try {
            await runCliAsync(["unmount", "--force", mntDir], { env: sandboxEnv });
          } catch {
            // ignore
          }
          server.close();
          rmSync(parentDir, { recursive: true, force: true });
        }
      });
    },
  );

  it.runIf(inFlow("suspend-resume"))(
    "BFS-1 AC20: Flush durability and token/SSE recovery survive simulated VM suspend and resume",
    async () => {
      const ws = `kernos-ac20-${randomUUID().slice(0, 6)}`;
      const secret = "gateway-ac20-signing-secret-0123456789";

      const hostFs = await BrainFs.open({ workspaceId: ws, databaseUrl });
      const seed = hostFs.beginTurn({ sessionId: "seed", turnId: "t1" });
      await seed.writeFile("build/output.txt", "before-suspend\n");
      await seed.commit("seed before suspend");

      const gateway = createGatewayHandler({
        databaseUrl,
        signingSecret: secret,
        workspaces: [hostFs],
      });
      const server = await gateway.listen();
      const proxy = new PausableTcpProxy(server.port);
      const proxyPort = await proxy.start();

      const minted = await mintGatewayToken({
        databaseUrl,
        signingSecret: secret,
        workspaceId: ws,
        sessionId: "vm-suspend-session",
        ttlSecs: 2,
        maxSessionSecs: 3600,
      });

      const parentDir = mkdtempSync(join(tmpdir(), "brainfs-ac20-"));
      const wsDir = join(parentDir, "ws");
      const sandboxEnv: Record<string, string> = {
        PATH: `/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: parentDir,
        TMPDIR: tmpdir(),
        BRAINFS_GATEWAY_URL: `http://127.0.0.1:${proxyPort}`,
        BRAINFS_TOKEN: minted.accessToken,
        BRAINFS_REFRESH_TOKEN: minted.refreshToken,
      };

      try {
        await runCliAsync(
          ["mount", "--auto", "--daemon", "--fuse-probe-override", "enoent", wsDir],
          {
            env: sandboxEnv,
          },
        );

        // Pause network & wait past the 2s accessToken TTL to simulate VM hibernation
        proxy.pause();
        writeFileSync(join(wsDir, "build/output.txt"), "after-vm-resume-durable\n");

        const remoteTurn = hostFs.beginTurn({ sessionId: "host", turnId: "t2" });
        await remoteTurn.writeFile("README.md", "# Missed While Suspended\n");
        await remoteTurn.commit("commit during suspend");

        await sleep(3_200);

        // Resume network connectivity
        proxy.resume();

        // Flush refreshes bearer token automatically and commits dirty local file
        await runCliAsync(["flush", wsDir], { env: sandboxEnv });

        // Wait for SSE reconnect (`Last-Event-ID`) to replay README.md
        await waitUntil(() => existsSync(join(wsDir, "README.md")), 10_000);
        expect(readFileSync(join(wsDir, "README.md"), "utf8")).toBe("# Missed While Suspended\n");
        expect(await hostFs.readText("build/output.txt")).toBe("after-vm-resume-durable\n");

        const statusAfter = JSON.parse(
          await runCliAsync(["status", wsDir, "--json"], { env: sandboxEnv }),
        ) as { dirtyFiles: number };
        expect(statusAfter.dirtyFiles).toBe(0);
      } finally {
        try {
          await runCliAsync(["unmount", wsDir], { env: sandboxEnv });
        } catch {
          // ignore
        }
        await proxy.close();
        server.close();
        rmSync(parentDir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(inFlow("local-cli"))(
    "Opus 5.5 lazy hydration: 0 blob fetches on mount, accurate stat size, unhydrated directory rename, and non-zero unmount on flush failure",
    async () => {
      const ws = `adv-lazy-mnt-${randomUUID().slice(0, 6)}`;
      const secret = "lazy-mount-gateway-signing-secret-01234";
      const parentDir = mkdtempSync(join(tmpdir(), "brainfs-lazy-"));
      const objStoreDir = join(parentDir, "objstore");
      const hostFs = await BrainFs.open({
        workspaceId: ws,
        databaseUrl,
        objectStoreDir: objStoreDir,
      });

      const seed = hostFs.beginTurn({ sessionId: "seed", turnId: "seed-lazy" });
      await seed.writeFile("pkg/alpha.txt", "alpha-lazy-payload-12345\n");
      await seed.writeFile("pkg/beta.txt", "beta-lazy-payload-67890\n");
      await seed.writeFile("other/untouched.txt", "never-opened-at-all\n");
      await seed.commit("seed lazy tree");

      const gateway = createGatewayHandler({ fs: hostFs, signingSecret: secret });
      const server = await gateway.listen();
      const proxy = new PausableTcpProxy(server.port);
      const proxyPort = await proxy.start();

      const wsDir = join(parentDir, "workspace");
      const minted = await mintGatewayToken({
        databaseUrl,
        signingSecret: secret,
        workspaceId: ws,
        sessionId: "lazy-client",
      });

      const sandboxEnv: Record<string, string> = {
        PATH: `/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: parentDir,
        TMPDIR: tmpdir(),
        BRAINFS_GATEWAY_URL: `http://127.0.0.1:${proxyPort}`,
        BRAINFS_TOKEN: minted.accessToken,
        BRAINFS_REFRESH_TOKEN: minted.refreshToken,
      };

      try {
        // BFS-17 AC14: background saves are off, so every unflushed edit stays local until a
        // flush. The race-window checks below depend on that.
        await runCliAsync(["mount", "--daemon", "--auto-sync-ms", "0", wsDir], { env: sandboxEnv });

        // 1. [HIGH #7]: Mounting fetches ZERO blobs up front while reporting exact remote byte_size!
        expect(proxy.blobGetCount).toBe(0);
        expect((await statAsync(join(wsDir, "pkg/alpha.txt"))).size).toBe(25);
        expect((await statAsync(join(wsDir, "other/untouched.txt"))).size).toBe(20);
        expect(proxy.blobGetCount).toBe(0);

        // 2. [MEDIUM #17]: Renaming a directory of unhydrated files preserves lazy metadata without fetching blobs!
        await execFileAsync("mv", [join(wsDir, "pkg"), join(wsDir, "renamed_pkg")]);
        expect(proxy.blobGetCount).toBe(0);
        expect((await statAsync(join(wsDir, "renamed_pkg/alpha.txt"))).size).toBe(25);

        // Reading ONE file inside the renamed directory hydrates ONLY that 1 blob!
        // (Use async fs.promises so Node's JS event loop remains free to forward PausableTcpProxy sockets.)
        expect(await readFileAsync(join(wsDir, "renamed_pkg/alpha.txt"), "utf8")).toBe(
          "alpha-lazy-payload-12345\n",
        );
        expect(proxy.blobGetCount).toBe(1);

        // Flushing after directory rename commits BOTH renamed_pkg/alpha.txt AND unhydrated renamed_pkg/beta.txt
        // with ZERO additional blob downloads!
        await runCliAsync(["flush", wsDir], { env: sandboxEnv });
        expect(proxy.blobGetCount).toBe(1);
        expect(await hostFs.readText("renamed_pkg/beta.txt")).toBe("beta-lazy-payload-67890\n");

        // [Pass 3 H2]: Remote rename of `other/untouched.txt -> other/moved.txt` while `other/untouched.txt`
        // has unflushed local edits MUST preserve the local edits at `other/untouched.txt`!
        await writeFileAsync(join(wsDir, "other/untouched.txt"), "local-unflushed-edit-keep-me\n");
        const extRename = hostFs.beginTurn({ sessionId: "remote-agent", turnId: "ext-mv-h2" });
        await extRename.renameFile("other/untouched.txt", "other/moved.txt");
        await extRename.commit("remote agent moves other/untouched.txt");
        // Catch up + flush on mount must upload our preserved local edit AND materialize other/moved.txt!
        await runCliAsync(["flush", wsDir], { env: sandboxEnv });
        expect(await readFileAsync(join(wsDir, "other/untouched.txt"), "utf8")).toBe(
          "local-unflushed-edit-keep-me\n",
        );
        expect(await hostFs.readText("other/untouched.txt")).toBe("local-unflushed-edit-keep-me\n");
        expect(await hostFs.readText("other/moved.txt")).toBe("never-opened-at-all\n");

        // [Pass 4 H3]: Creating a brand-new local file with NO baseline yet (`other/new-untracked.txt`),
        // while a remote commit writes to that exact same path BEFORE local flush, MUST NOT overwrite
        // the unflushed local file!
        await writeFileAsync(join(wsDir, "other/new-untracked.txt"), "local-brand-new-keep-me\n");
        const extCollide = hostFs.beginTurn({
          sessionId: "remote-agent",
          turnId: "ext-collide-h3",
        });
        await extCollide.writeFile("other/new-untracked.txt", "remote-would-clobber\n");
        await extCollide.commit("remote creates colliding path");
        // Wait for SSE / catch-up and verify local brand-new file was NOT clobbered!
        await new Promise((r) => setTimeout(r, 350));
        expect(await readFileAsync(join(wsDir, "other/new-untracked.txt"), "utf8")).toBe(
          "local-brand-new-keep-me\n",
        );
        // Remove colliding untracked file after verifying preservation so subsequent clean flush tests proceed
        rmSync(join(wsDir, "other/new-untracked.txt"), { force: true });
        const extClean = hostFs.beginTurn({
          sessionId: "remote-agent",
          turnId: "ext-collide-clean",
        });
        await extClean.deleteFile("other/new-untracked.txt");
        await extClean.commit("clean up colliding remote test file");
        await runCliAsync(["flush", wsDir], { env: sandboxEnv });

        // [Pass 5 H3]: Moving a directory containing a deep relative symlink shallower so that the
        // contained symlink would escape the workspace root MUST be rejected!
        await execFileAsync("mkdir", ["-p", join(wsDir, "deep/sub")]);
        await execFileAsync("ln", [
          "-s",
          "../../renamed_pkg/alpha.txt",
          join(wsDir, "deep/sub/ok_link"),
        ]);
        await expect(
          execFileAsync("mv", [join(wsDir, "deep/sub"), join(wsDir, "moved_shallow")]),
        ).rejects.toThrow();
        unlinkSync(join(wsDir, "deep/sub/ok_link"));
        rmdirSync(join(wsDir, "deep/sub"));
        rmdirSync(join(wsDir, "deep"));

        // [Pass 2 H3]: Flushing a > 2 MiB file over the kernel mount streams via PUT /v1/blobs/{sha256} without 413!
        const largeBuf = Buffer.alloc(2_200_000, 0x7a);
        await writeFileAsync(join(wsDir, "renamed_pkg/large.bin"), largeBuf);
        await runCliAsync(["flush", wsDir], { env: sandboxEnv });
        expect((await hostFs.readFile("renamed_pkg/large.bin")).length).toBe(2_200_000);

        // 3. [HIGH #8] & [Pass 2 H2]: Write-ahead dirty_marker is written BEFORE unmount/SIGKILL,
        // and unmounting without --force while gateway is unreachable exits non-zero!
        await writeFileAsync(
          join(wsDir, "renamed_pkg/dirty_local.txt"),
          "uncommitted-important-work\n",
        );
        const rtDir = mountRuntimeDirFor(wsDir);
        expect(existsSync(join(rtDir, "dirty_marker"))).toBe(true);
        proxy.pause();

        await expect(runCliAsync(["unmount", wsDir], { env: sandboxEnv })).rejects.toThrow();

        // Forced unmount succeeds cleanly without hanging on paused network
        await runCliAsync(["unmount", "--force", wsDir], { env: sandboxEnv });

        // Next mount preserves uncommitted staging files instead of deleting them!
        proxy.resume();
        await runCliAsync(["mount", "--daemon", "--auto-sync-ms", "0", wsDir], { env: sandboxEnv });
        const rtEntries = readdirSync(rtDir);
        const preservedDir = rtEntries.find((n) => n.startsWith("preserved-dirty-"));
        expect(preservedDir).toBeDefined();
        await runCliAsync(["unmount", "--force", wsDir], { env: sandboxEnv });
      } finally {
        try {
          await runCliAsync(["unmount", "--force", wsDir], { env: sandboxEnv });
        } catch {
          // already unmounted
        }
        await proxy.close();
        server.close();
        rmSync(parentDir, { recursive: true, force: true });
      }
    },
  );

  describe.runIf(inFlow("live-vercel") || inFlow("live-modal"))(
    "R14: Live Vercel Sandbox and Modal Sandbox end-to-end verification",
    () => {
      const cloudSecret = "cloud-sandbox-gateway-signing-secret-99";
      let gatewayServer: { port: number; url: string; close: () => void } | null = null;
      let tunnel: { url: string; stop: () => Promise<void> } | null = null;

      beforeAll(async () => {
        if (!existsSync(LINUX_MUSL_BRAINFS_BIN)) {
          throw new Error(
            `Missing static Linux musl binary at ${LINUX_MUSL_BRAINFS_BIN}; run cargo zigbuild first`,
          );
        }
        const gateway = createGatewayHandler({
          databaseUrl,
          signingSecret: cloudSecret,
        });
        gatewayServer = await gateway.listen();
        tunnel = await startNgrokHttpsTunnel(gatewayServer.port);
      });

      afterAll(async () => {
        await tunnel?.stop();
        gatewayServer?.close();
      });

      it.runIf(inFlow("live-vercel"))(
        "BFS-1 AC25: Live Vercel Sandbox mounts a workspace over kernel FUSE, commits Git and file changes, and receives host turn updates",
        async () => {
          const ws = `kernos-vercel-${randomUUID().slice(0, 6)}`;
          const hostFs = await BrainFs.open({ workspaceId: ws, databaseUrl });
          const seed = hostFs.beginTurn({ sessionId: "seed", turnId: "t1" });
          await seed.writeFile("src/index.ts", 'export const origin = "postgres-host";\n');
          await seed.commit("seed vercel workspace");

          const minted = await mintGatewayToken({
            databaseUrl,
            signingSecret: cloudSecret,
            workspaceId: ws,
            sessionId: "vercel-sandbox-s1",
          });

          const creds = await resolveVercelCredentials();
          const muslBytes = readFileSync(LINUX_MUSL_BRAINFS_BIN);

          if (!tunnel) {
            throw new Error("ngrok tunnel not initialized");
          }
          const tunnelUrl = tunnel.url;

          const sb = await VercelSandbox.create({
            ...creds,
            timeout: 180_000,
            env: {
              BRAINFS_GATEWAY_URL: tunnelUrl,
              BRAINFS_TOKEN: minted.accessToken,
              BRAINFS_REFRESH_TOKEN: minted.refreshToken,
            },
          });

          try {
            // Confirm zero database credentials exist in the Vercel Sandbox environment
            const envCheck = await sb.runCommand("env");
            const envText = await envCheck.stdout();
            expect(envText).not.toContain("POSTGRES_PASSWORD");
            expect(envText).not.toContain("DATABASE_URL");
            expect(envText).not.toContain(databaseUrl);

            await sb.writeFiles([{ path: "/tmp/brainfs", content: muslBytes, mode: 0o755 }]);

            // Mount /workspace over kernel FUSE3 (`sudo: true` -> direct /dev/fuse + mount(2), zero package installs!)
            const mountRes = await sb.runCommand({
              cmd: "sh",
              args: [
                "-lc",
                "cp /tmp/brainfs /usr/local/bin/brainfs && chmod 0755 /usr/local/bin/brainfs && mkdir -p /workspace && /usr/local/bin/brainfs mount --daemon /workspace && grep '/workspace fuse' /proc/mounts",
              ],
              sudo: true,
              env: {
                BRAINFS_GATEWAY_URL: tunnelUrl,
                BRAINFS_TOKEN: minted.accessToken,
                BRAINFS_REFRESH_TOKEN: minted.refreshToken,
              },
            });
            if (mountRes.exitCode !== 0) {
              throw new Error(
                `Vercel FUSE mount failed (${mountRes.exitCode}): ${await mountRes.stderr()} / ${await mountRes.stdout()}`,
              );
            }
            expect(await mountRes.stdout()).toContain("/workspace fuse");

            // Run git init + commit + write src/from-vercel.ts + brainfs flush /workspace as sandbox user
            const gitAndWrite = await sb.runCommand({
              cmd: "sh",
              args: [
                "-lc",
                [
                  "cd /workspace",
                  "cat src/index.ts",
                  'git init && git config user.email "vercel@braingrid.ai" && git config user.name "Vercel Sandbox"',
                  'echo "export const fromVercel = 1;" > src/from-vercel.ts',
                  'git add . && git commit -m "vercel"',
                  "/usr/local/bin/brainfs flush /workspace",
                ].join(" && "),
              ],
            });
            if (gitAndWrite.exitCode !== 0) {
              throw new Error(
                `Vercel git/flush failed (${gitAndWrite.exitCode}): ${await gitAndWrite.stderr()} / ${await gitAndWrite.stdout()}`,
              );
            }

            const persisted = await hostFs.listFiles();
            const persistedPaths = persisted.map((f) => f.path);
            expect(persistedPaths).toContain("src/from-vercel.ts");
            expect(persistedPaths).toContain(".git/HEAD");
            expect(await hostFs.readText("src/from-vercel.ts")).toBe(
              "export const fromVercel = 1;\n",
            );

            // Host AI turn commits README.md -> delivered over SSE into /workspace/README.md inside Vercel Sandbox
            const hostTurn = hostFs.beginTurn({ sessionId: "host-ai", turnId: "t2" });
            const expectedReadme = "# Synced Live Into Vercel Firecracker FUSE\n";
            await hostTurn.writeFile("README.md", expectedReadme);
            await hostTurn.commit("host turn readme");

            await waitUntil(
              async () => {
                const probe = await sb.runCommand("sh", [
                  "-lc",
                  "test -f /workspace/README.md && cat /workspace/README.md",
                ]);
                return probe.exitCode === 0 && (await probe.stdout()) === expectedReadme;
              },
              15_000,
              400,
            );
          } finally {
            await sb.stop({ blocking: true });
          }
        },
      );

      it.runIf(inFlow("live-modal"))(
        "BFS-1 AC26: Live Modal Sandbox runs unshared FUSE subshell mounts and --auto sync across independent exec calls",
        async () => {
          const ws = `kernos-modal-${randomUUID().slice(0, 6)}`;
          const hostFs = await BrainFs.open({ workspaceId: ws, databaseUrl });
          const seed = hostFs.beginTurn({ sessionId: "seed", turnId: "t1" });
          await seed.writeFile("app.py", "print('hello from postgres')\n");
          await seed.commit("seed modal workspace");

          const minted = await mintGatewayToken({
            databaseUrl,
            signingSecret: cloudSecret,
            workspaceId: ws,
            sessionId: "modal-sandbox-s1",
          });

          const modal = resolveModalClient();
          const app = await modal.apps.fromName("brainfs-ci-sandboxes", { createIfMissing: true });
          const image = modal.images.fromRegistry("debian:bookworm-slim");
          if (!tunnel) {
            throw new Error("ngrok tunnel not initialized");
          }
          const sb = await modal.sandboxes.create(app, image, {
            timeoutMs: 180_000,
            env: {
              BRAINFS_GATEWAY_URL: tunnel.url,
              BRAINFS_TOKEN: minted.accessToken,
              BRAINFS_REFRESH_TOKEN: minted.refreshToken,
            },
          });

          try {
            // The sandbox id shows the backend: modal >= 0.11.0 creates on Modal's new one.
            expect(modalSandboxBackend(sb.sandboxId)).toBe("new");

            await sb.filesystem.copyFromLocal(LINUX_MUSL_BRAINFS_BIN, "/usr/local/bin/brainfs");
            const chmodProc = await sb.exec(["chmod", "0755", "/usr/local/bin/brainfs"]);
            expect(await chmodProc.wait()).toBe(0);

            // 1. Subshell mount (`brainfs mount /mnt/ws -- sh -lc ...`)
            const subshellProc = await sb.exec([
              "/usr/local/bin/brainfs",
              "mount",
              "/mnt/ws",
              "--",
              "sh",
              "-lc",
              "echo '# fuse' >> /mnt/ws/app.py && /usr/local/bin/brainfs flush /mnt/ws",
            ]);
            const subshellExit = await subshellProc.wait();
            if (subshellExit !== 0) {
              throw new Error(
                `Modal subshell mount failed (${subshellExit}): ${await subshellProc.stderr.readText()} / ${await subshellProc.stdout.readText()}`,
              );
            }

            expect(await hostFs.readText("app.py")).toBe("print('hello from postgres')\n# fuse\n");

            // 2. `--auto --daemon` across independent `sb.exec` calls
            const autoStartProc = await sb.exec([
              "/usr/local/bin/brainfs",
              "mount",
              "--auto",
              "--daemon",
              "/workspace",
            ]);
            const autoExit = await autoStartProc.wait();
            if (autoExit !== 0) {
              throw new Error(
                `Modal --auto --daemon failed (${autoExit}): ${await autoStartProc.stderr.readText()}`,
              );
            }

            const writeSyncProc = await sb.exec([
              "sh",
              "-lc",
              "echo 'synced-from-modal' > /workspace/modal-sync.txt && /usr/local/bin/brainfs flush /workspace",
            ]);
            expect(await writeSyncProc.wait()).toBe(0);
            expect(await hostFs.readText("modal-sync.txt")).toBe("synced-from-modal\n");

            // Host turn commits `from-host.txt` -> materializes in subsequent `sb.exec` call
            const hostTurn = hostFs.beginTurn({ sessionId: "host-ai", turnId: "t2" });
            await hostTurn.writeFile("from-host.txt", "delivered-to-modal-over-sse\n");
            await hostTurn.commit("host turn to modal");

            await waitUntil(
              async () => {
                const checkProc = await sb.exec([
                  "sh",
                  "-lc",
                  "test -f /workspace/from-host.txt && cat /workspace/from-host.txt",
                ]);
                const code = await checkProc.wait();
                const out = await checkProc.stdout.readText();
                return code === 0 && out === "delivered-to-modal-over-sse\n";
              },
              15_000,
              400,
            );
          } finally {
            await sb.terminate();
            modal.close();
          }
        },
      );
    },
  );

  describe.runIf(inFlow("bench") || inFlow("bench-live"))(
    "BFS-14 R3: bench-cloud-sandboxes.mjs dry-run and live cloud benchmark cleanup",
    () => {
      const benchScriptPath = resolve(REPO_ROOT, "scripts/bench-cloud-sandboxes.mjs");

      interface BenchCloudHelpers {
        runChildWithSignalTeardown: (opts: {
          spawnChild: () => ChildProcess;
          waitForReady: (child: ChildProcess) => Promise<void>;
          signal?: NodeJS.Signals;
          killTimeoutMs?: number;
          cleanupExternal?: () => Promise<void>;
        }) => Promise<number | null>;
        verifyExternalResourceCleanup: (
          resources: {
            containerId?: string | null;
            containerName?: string | null;
            gatewayPort?: number | null;
            localMountpoint?: string | null;
            canonicalLocalMountpoint?: string | null;
            ngrokPid?: number | null;
            vercelSandboxIds?: string[];
            vercelSnapshotId?: string | null;
            modalSandboxIds?: string[];
            modalVolumeId?: string | null;
          },
          probes?: {
            getVercelSandboxStatus?: (id: string) => Promise<string>;
            getVercelSnapshotStatus?: (id: string) => Promise<string>;
            pollModalSandbox?: (id: string) => Promise<number | null>;
            getModalVolumeState?: (id: string) => Promise<string>;
          },
        ) => Promise<void>;
        createLiveProviderCleanupProbes: (deps: {
          VercelSandbox: typeof VercelSandbox;
          VercelSnapshot: typeof VercelSnapshot;
          vercelCreds: Record<string, string>;
          modalClient: ModalClient;
        }) => {
          getVercelSandboxStatus: (id: string) => Promise<string>;
          getVercelSnapshotStatus: (id: string) => Promise<string>;
          pollModalSandbox: (id: string) => Promise<number | null>;
          getModalVolumeState: (id: string) => Promise<string>;
        };
        resolveVercelCredentials: () => Promise<Record<string, string>>;
        resolveModalClient: (ModalCtor: typeof ModalClient) => ModalClient;
      }

      const loadBenchHelpers = async (): Promise<BenchCloudHelpers> =>
        (await import(pathToFileURL(benchScriptPath).href)) as BenchCloudHelpers;

      const listBenchContainers = (): string[] =>
        execFileSync("docker", ["ps", "-a", "--format", "{{.Names}}"], {
          encoding: "utf8",
          env: DOCKER_ENV,
        })
          .split(/\r?\n/)
          .filter((n) => n.startsWith("brainfs-cloud-bench-"));

      it.runIf(inFlow("bench"))(
        "BFS-14 AC3.1: --dry-run, CLI validation, and SIGTERM teardown leave zero leaked containers",
        async () => {
          const helpers = await loadBenchHelpers();
          const dryRunEnv: NodeJS.ProcessEnv = {
            ...process.env,
            PATH: dirname(process.execPath),
            BRAINFS_BENCH_DATABASE_URL: "",
            VERCEL_TOKEN: "",
            VERCEL_OIDC_TOKEN: "",
            MODAL_TOKEN_ID: "",
            MODAL_TOKEN_SECRET: "",
          };
          const { stdout } = await execFileAsync(process.execPath, [benchScriptPath, "--dry-run"], {
            cwd: REPO_ROOT,
            encoding: "utf8",
            timeout: 15_000,
            env: dryRunEnv,
          });
          const parsed = JSON.parse(stdout.trim()) as {
            dryRun: boolean;
            sandboxTimeoutMs: number;
            snapshotExpirationMs: number;
            modalPollMs: number;
            signalHandlers: string[];
            suites: Record<string, string[]>;
          };
          expect(parsed.dryRun).toBe(true);
          expect(parsed.sandboxTimeoutMs).toBe(180_000);
          expect(parsed.snapshotExpirationMs).toBe(86_400_000);
          expect(parsed.modalPollMs).toBe(6_000);
          expect(parsed.signalHandlers).toEqual(["SIGINT", "SIGTERM"]);
          expect(Object.keys(parsed.suites)).toEqual([
            "brainfsHost",
            "coLocatedMount",
            "vercel",
            "modal",
          ]);
          expect(parsed.suites.brainfsHost?.length).toBeGreaterThan(0);
          expect(parsed.suites.coLocatedMount?.length).toBeGreaterThan(0);
          expect(parsed.suites.vercel?.length).toBeGreaterThan(0);
          expect(parsed.suites.modal?.length).toBeGreaterThan(0);

          const helpRun = await execFileAsync(process.execPath, [benchScriptPath, "--help"], {
            cwd: REPO_ROOT,
            encoding: "utf8",
            timeout: 10_000,
          });
          expect(helpRun.stdout).toContain("--dry-run");

          await expect(
            execFileAsync(process.execPath, [benchScriptPath, "--iters", "abc"], {
              cwd: REPO_ROOT,
              timeout: 10_000,
            }),
          ).rejects.toThrow();
          await expect(
            execFileAsync(process.execPath, [benchScriptPath, "--only", "bogus"], {
              cwd: REPO_ROOT,
              timeout: 10_000,
            }),
          ).rejects.toThrow();

          // Spawn --only brainfsHost without --db-url, wait for its ephemeral Postgres container, then send SIGTERM
          const envWithoutDb: NodeJS.ProcessEnv = {
            ...DOCKER_ENV,
            BRAINFS_BENCH_DATABASE_URL: "",
            BRAINFS_BENCH_ALLOW_DEBUG_NAPI: "1",
          };
          const beforeContainers = new Set(listBenchContainers());
          let leakedAfterSignal: string[] = [];

          const exitCode = await helpers.runChildWithSignalTeardown({
            spawnChild: () =>
              spawn(
                process.execPath,
                [benchScriptPath, "--only", "brainfsHost", "--iters", "400", "--warmup", "10"],
                { cwd: REPO_ROOT, env: envWithoutDb, stdio: "ignore" },
              ),
            waitForReady: async (child) => {
              await waitUntil(
                () => {
                  if (child.exitCode !== null) {
                    throw new Error(
                      `bench-cloud-sandboxes exited early with code ${child.exitCode}`,
                    );
                  }
                  const cur = listBenchContainers().filter((n) => !beforeContainers.has(n));
                  return cur.length > 0;
                },
                20_000,
                150,
              );
            },
            signal: "SIGTERM",
            cleanupExternal: async () => {
              leakedAfterSignal = listBenchContainers().filter((n) => !beforeContainers.has(n));
              for (const containerName of leakedAfterSignal) {
                removeContainer(containerName);
              }
            },
          });
          expect(exitCode).toBe(143);
          expect(leakedAfterSignal).toEqual([]);
        },
        45_000,
      );

      it.runIf(inFlow("bench-live"))(
        "BFS-14 AC3.2: live run reports measured p50 read, write, and Vercel snapshot handoff latencies across all four suites with 0 leaked resources",
        async () => {
          const helpers = await loadBenchHelpers();
          const scratch = mkdtempSync(join(tmpdir(), "brainfs-ac3-live-"));
          const jsonOut = join(scratch, "cloud-bench-out.json");
          const envWithoutDb: NodeJS.ProcessEnv = { ...DOCKER_ENV, BRAINFS_BENCH_DATABASE_URL: "" };
          let modalVerifyClient: ModalClient | null = null;
          try {
            await execFileAsync(
              process.execPath,
              [
                benchScriptPath,
                "--iters",
                "1",
                "--warmup",
                "0",
                "--batch-iters",
                "1",
                "--modal-poll-ms",
                "1500",
                "--json-out",
                jsonOut,
              ],
              {
                cwd: REPO_ROOT,
                encoding: "utf8",
                timeout: 260_000,
                env: envWithoutDb,
              },
            );
            const report = JSON.parse(readFileSync(jsonOut, "utf8")) as {
              resources: {
                containerId: string | null;
                containerName: string | null;
                gatewayPort: number | null;
                localMountpoint: string | null;
                canonicalLocalMountpoint: string | null;
                ngrokPid: number | null;
                vercelSandboxIds: string[];
                vercelSnapshotId: string | null;
                modalSandboxIds: string[];
                modalVolumeId: string | null;
              };
              cleanup: {
                pending: number;
                failed: number;
                errors: string[];
                containersRemoved: number;
                tunnelsStopped: number;
                gatewaysClosed: number;
                localMountsUnmounted: number;
                snapshotsDeleted: number;
                vercelSandboxesStopped: number;
                modalSandboxesTerminated: number;
                modalVolumesClosed: number;
                modalClientsClosed: number;
              };
              brainfsHost: {
                warmOpenTurnMs: { p50: number };
                read1_4k: { p50: number };
                write1_4k: { p50: number };
                read100_4k: { p50: number };
                write100_4k: { p50: number };
              };
              coLocatedMount: {
                read1_4k_cold_ms: number;
                read1_4k_warm: { p50: number };
                read100_4k_warm: { p50: number };
                write1_4k_durable_flush: { p50: number };
                write100_4k_durable_flush: { p50: number };
              };
              vercel: {
                hostSdk_read1_4k: { p50: number };
                hostSdk_write1_4k: { p50: number };
                inVmBrainfsFuse: {
                  read1_4k_warm: { p50: number };
                  write1_4k_durable_flush: { p50: number };
                };
                nativeCrossSandboxTotalMs: number;
              };
              modal: {
                hostSdk_read1_4k: { p50: number };
                hostSdk_write1_4k: { p50: number };
                inSandboxBrainfsAutoSync: {
                  read1_4k_warm: { p50: number };
                  write1_4k_durable_flush: { p50: number };
                };
                volumeCrossSandbox: {
                  reloadVolumes: { windowMs: number; calls: number; error: string | null };
                };
              };
            };

            expect(report.cleanup.pending).toBe(0);
            expect(report.cleanup.failed).toBe(0);
            expect(report.cleanup.errors).toEqual([]);
            expect(report.cleanup.containersRemoved).toBe(1);
            expect(report.cleanup.tunnelsStopped).toBe(1);
            expect(report.cleanup.gatewaysClosed).toBe(1);
            expect(report.cleanup.localMountsUnmounted).toBe(1);
            expect(report.cleanup.snapshotsDeleted).toBe(1);
            expect(report.cleanup.vercelSandboxesStopped).toBe(1);
            expect(report.cleanup.modalSandboxesTerminated).toBeGreaterThanOrEqual(2);
            expect(report.cleanup.modalVolumesClosed).toBe(1);
            expect(report.cleanup.modalClientsClosed).toBe(1);

            expect(report.resources.containerId).toBeTruthy();
            expect(report.resources.gatewayPort).toBeGreaterThan(0);
            expect(report.resources.localMountpoint).toBeTruthy();
            expect(report.resources.ngrokPid).toBeGreaterThan(0);
            expect(report.resources.vercelSandboxIds.length).toBeGreaterThanOrEqual(2);
            expect(report.resources.vercelSnapshotId).toBeTruthy();
            expect(report.resources.modalSandboxIds.length).toBeGreaterThanOrEqual(2);
            expect(report.resources.modalVolumeId).toBeTruthy();

            const vercelCreds = await helpers.resolveVercelCredentials();
            const modalClient = helpers.resolveModalClient(ModalClient);
            modalVerifyClient = modalClient;

            await helpers.verifyExternalResourceCleanup(
              report.resources,
              helpers.createLiveProviderCleanupProbes({
                VercelSandbox,
                VercelSnapshot,
                vercelCreds,
                modalClient,
              }),
            );

            // Every benchmark sandbox ran on Modal's new backend (the id form shows it).
            expect(report.resources.modalSandboxIds.map(modalSandboxBackend)).toEqual(
              report.resources.modalSandboxIds.map(() => "new"),
            );

            expect(report.brainfsHost.warmOpenTurnMs.p50).toBeGreaterThan(0);
            expect(report.brainfsHost.read1_4k.p50).toBeGreaterThan(0);
            expect(report.brainfsHost.write1_4k.p50).toBeGreaterThan(0);
            expect(report.brainfsHost.read100_4k.p50).toBeGreaterThan(0);
            expect(report.brainfsHost.write100_4k.p50).toBeGreaterThan(0);

            expect(report.coLocatedMount.read1_4k_cold_ms).toBeGreaterThan(0);
            expect(report.coLocatedMount.read1_4k_warm.p50).toBeGreaterThan(0);
            expect(report.coLocatedMount.read100_4k_warm.p50).toBeGreaterThan(0);
            expect(report.coLocatedMount.write1_4k_durable_flush.p50).toBeGreaterThan(0);
            expect(report.coLocatedMount.write100_4k_durable_flush.p50).toBeGreaterThan(0);

            expect(report.vercel.hostSdk_read1_4k.p50).toBeGreaterThan(0);
            expect(report.vercel.hostSdk_write1_4k.p50).toBeGreaterThan(0);
            expect(report.vercel.inVmBrainfsFuse.read1_4k_warm.p50).toBeGreaterThan(0);
            expect(report.vercel.inVmBrainfsFuse.write1_4k_durable_flush.p50).toBeGreaterThan(0);
            expect(report.vercel.nativeCrossSandboxTotalMs).toBeGreaterThan(0);

            expect(report.modal.hostSdk_read1_4k.p50).toBeGreaterThan(0);
            expect(report.modal.hostSdk_write1_4k.p50).toBeGreaterThan(0);
            expect(report.modal.inSandboxBrainfsAutoSync.read1_4k_warm.p50).toBeGreaterThan(0);
            expect(
              report.modal.inSandboxBrainfsAutoSync.write1_4k_durable_flush.p50,
            ).toBeGreaterThan(0);
            // modal >= 0.11.0: Sandbox B reloads its Volumes in the cross-sandbox handoff phase.
            expect(report.modal.volumeCrossSandbox.reloadVolumes.windowMs).toBe(3_000);
            expect(report.modal.volumeCrossSandbox.reloadVolumes.calls).toBeGreaterThan(0);
            expect(report.modal.volumeCrossSandbox.reloadVolumes.error).toBeNull();
          } finally {
            modalVerifyClient?.close();
            rmSync(scratch, { recursive: true, force: true });
          }
        },
        280_000,
      );
    },
  );
});
