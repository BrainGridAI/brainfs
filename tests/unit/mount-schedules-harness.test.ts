import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// BFS-51 R9: the harness of tests/integration/mount-schedules.test.ts, run with no mount. The
// test reads that file from its own tree and runs its code: the shell of xattrs() with sh, and
// runSchedule() against a fake mount and store.

const REPO = resolve(import.meta.dirname, "../..");
const SOURCE = readFileSync(resolve(REPO, "tests/integration/mount-schedules.test.ts"), "utf8");
const work = mkdtempSync(join(tmpdir(), "bfs-sched-harness-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** The shell lines of xattrs(), as the source holds them. */
function xattrsScript(): string {
  const start = SOURCE.indexOf("async function xattrs(");
  const open = SOURCE.indexOf("[", SOURCE.indexOf("m.h.sh(", start));
  const close = SOURCE.indexOf('].join("\\n")', open);
  const lines = new Function(`return ${SOURCE.slice(open, close + 1)};`)() as string[];
  return lines.join("\n");
}

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("BFS-51 R9 the schedule harness reads the mount strictly", () => {
  it.skipIf(isRoot)(
    "BFS-51 AC17 harness: a stat error of an existing path is a failure, not a missing path",
    () => {
      const bin = join(work, "bin");
      mkdirSync(bin, { recursive: true });
      // A getfattr that answers, so that only the stat of the path can fail.
      writeFileSync(
        join(bin, "getfattr"),
        '#!/bin/sh\ncase "$*" in *dirty*) echo false;; *) echo 7;; esac\n',
      );
      chmodSync(join(bin, "getfattr"), 0o755);
      const locked = join(work, "locked");
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, "a.txt"), "x");
      chmodSync(locked, 0o000);
      try {
        const res = spawnSync("sh", ["-c", xattrsScript(), "sh", locked, "a.txt"], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
          encoding: "utf8",
        });
        // 3 means "the path does not exist": the file exists, so the harness must fail instead.
        expect(res.status).not.toBe(3);
        expect(res.status).toBe(4);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );
});

/** The source cut before its tests, with stub helpers and runSchedule exported. */
async function loadHarness(): Promise<{
  runSchedule: (m: unknown, n: number, events: unknown[]) => Promise<{ log: string[] }>;
}> {
  const stub = join(work, "stub.ts");
  writeFileSync(
    stub,
    [
      "export const sleep = async (_ms: number) => undefined;",
      "export async function waitUntil(p: () => Promise<boolean> | boolean, ms: number) {",
      "  for (let i = 0; i < 50; i++) if (await p()) return;",
      "  throw new Error('Condition did not become true within ' + ms + ' ms');",
      "}",
      "export const ensurePosixImage = async () => '';",
      "export class LinuxFuseHarness {}",
      "export const LOCAL_BRAINFS_BIN = '';",
      "export const setMountDatabase = () => undefined;",
      "export const withMount = async () => undefined;",
      "export const startTestPostgresContainer = async () => ({ url: '' });",
      "export const dropTestDatabase = async () => undefined;",
      "const none = () => undefined;",
      "export const afterAll = none, beforeAll = none, it = none, expect = none;",
      "export const describe = Object.assign(none, { skipIf: () => none });",
    ].join("\n"),
  );
  const counts = resolve(REPO, "tests/support/fv-next-counts.js");
  const cut = SOURCE.slice(0, SOURCE.indexOf("describe.skipIf("))
    .replace(/from "vitest";/, `from ${JSON.stringify(stub)};`)
    .replace(/from "\.\/helpers\/[^"]+";/g, `from ${JSON.stringify(stub)};`)
    .replace(/from "\.\.\/support\/fv-next-counts\.js";/, `from ${JSON.stringify(counts)};`);
  const file = join(work, "harness.ts");
  writeFileSync(file, `${cut}\nexport { runSchedule };\n`);
  return import(pathToFileURL(file).href);
}

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

/**
 * A mount that does not catch up until the end: a remote commit reaches the workspace only, so
 * the mount shows the older bytes. A write or a rename on the mount saves at once.
 */
function staleMount(
  opts: { eioReads?: string; xattrFails?: string; mvFails?: boolean; losesWrite?: string } = {},
) {
  let eio = opts.eioReads;
  let xattrFails = opts.xattrFails;
  const mount = new Map<string, string>([
    ["a.txt", "seed a\n"],
    ["b.txt", "seed b\n"],
  ]);
  const workspace = new Map(mount);
  const history: { commitId: number; message: string; sha256: string | null; path: string }[] = [];
  let head = 1;
  /** One commit of one or more changes, as a save of a rename is. */
  const commit = (changes: [string, string | null][], message: string) => {
    head += 1;
    for (const [path, text] of changes) {
      if (text === null) workspace.delete(path);
      else workspace.set(path, text);
      history.push({ commitId: head, message, sha256: text === null ? null : sha(text), path });
    }
  };
  const m = {
    env: {},
    dir: "/mnt",
    h: {
      sh: async (script: string, _env: unknown, args: string[]) => {
        const rel = args[1] ?? "";
        if (script.includes("getfattr")) {
          if (xattrFails === rel && mount.has(rel)) {
            // One getfattr of an existing file fails, as a mount that lost its attributes does.
            xattrFails = undefined;
            return { code: 4, stdout: "", stderr: `getfattr: ${rel}: Input/output error` };
          }
          return mount.has(rel)
            ? { code: 0, stdout: `${head} false`, stderr: "" }
            : { code: 3, stdout: "", stderr: "" };
        }
        if (script.includes("brainfs-conflict")) return { code: 0, stdout: "", stderr: "" };
        if (script.startsWith("mv ")) {
          const [from, to] = [args[1] ?? "", args[2] ?? ""];
          const bytes = mount.get(from);
          if (bytes === undefined) return { code: 1, stdout: "", stderr: "No such file" };
          if (opts.mvFails) return { code: 1, stdout: "", stderr: "mv: Input/output error" };
          mount.set(to, bytes);
          mount.delete(from);
          commit(
            [
              [to, bytes],
              [from, null],
            ],
            "mount",
          );
          return { code: 0, stdout: "", stderr: "" };
        }
        if (script.startsWith("cat ")) {
          if (eio === rel) {
            // One read of an existing file fails with EIO.
            eio = undefined;
            return { code: 1, stdout: "", stderr: `cat: ${rel}: Input/output error` };
          }
          const bytes = mount.get(rel);
          return bytes === undefined
            ? { code: 1, stdout: "", stderr: `cat: ${rel}: No such file or directory` }
            : { code: 0, stdout: bytes, stderr: "" };
        }
        throw new Error(`the fake mount has no answer for: ${script}`);
      },
    },
    write: async (rel: string, text: string) => {
      // A lost write: the mount and the workspace keep the older bytes, with no backup.
      if (opts.losesWrite === rel) return;
      mount.set(rel, text);
      commit([[rel, text]], "mount");
    },
    read: async (rel: string) => {
      if (eio === rel) {
        eio = undefined;
        return null;
      }
      return mount.get(rel) ?? null;
    },
    workspaceText: async (rel: string) => workspace.get(rel) ?? null,
    // The end of a schedule asks for the status: the mount catches up then.
    status: async () => {
      mount.clear();
      for (const [k, v] of workspace) mount.set(k, v);
      return { dirtyFiles: 0 };
    },
    head: async () => head,
    runtimeDir: async () => "/rt",
    daemonLog: async () => "",
    hostFs: {
      beginTurn: () => {
        let pending: [string, string] | null = null;
        return {
          writeFile: async (p: string, t: string) => {
            pending = [p, t];
          },
          commit: async () => {
            if (pending) commit([pending], "remote");
          },
        };
      },
      fileHistory: async (p: string) => history.filter((r) => r.path === p),
    },
    proxy: {
      nextResponseHeld: false,
      dropStreams: () => 0,
      holdNextResponse: () => new Promise(() => undefined),
      releaseNextResponse: () => undefined,
      cancelNextResponse: () => undefined,
      requests: () => ({}),
    },
  };
  return { m, workspace };
}

describe("BFS-51 R9 the schedule harness keeps its expectations", () => {
  it("BFS-51 AC17 harness: a rename of a stale source never makes the run accept a lost remote version", async () => {
    const { runSchedule } = await loadHarness();
    const { m, workspace } = staleMount();
    const events = [
      { kind: "remote", path: "a.txt", same: false, delayMs: 0 },
      { kind: "rename", from: "a.txt", to: "b.txt", delayMs: 0 },
    ];
    const passed = await runSchedule(m, 0, events).then(
      () => true,
      () => false,
    );
    const remote = [...workspace.values()].some((t) => t.includes("remote v1 of a.txt"));
    // The run may fail, or skip the rename; it must not pass once the remote version is gone.
    expect(
      passed && !remote,
      `the run passed and the workspace holds ${JSON.stringify([...workspace])}`,
    ).toBe(false);
  });

  it("BFS-51 AC17 harness: a read error of a rename source fails the run, it is not a missing file", async () => {
    const { runSchedule } = await loadHarness();
    const { m, workspace } = staleMount({ eioReads: "a.txt" });
    const events = [{ kind: "rename", from: "a.txt", to: "b.txt", delayMs: 0 }];
    const outcome = await runSchedule(m, 0, events).then(
      (r) => r.log.join("; "),
      (e: unknown) => `failed: ${String(e)}`,
    );
    // a.txt exists: a run that skips its rename as missing and passes has lost an event.
    expect(outcome).not.toMatch(/skipped, a\.txt does not exist/);
    expect(workspace.get("a.txt")).toBe("seed a\n");
  });

  it("BFS-51 AC17 harness: a failed xattr read of an existing path fails the run, it is no missing path", async () => {
    const { runSchedule } = await loadHarness();
    const { m } = staleMount({ xattrFails: "a.txt" });
    const events = [{ kind: "write", path: "b.txt", delayMs: 0 }];
    const outcome = await runSchedule(m, 0, events).then(
      () => "passed",
      (e: unknown) => `failed: ${String(e)}`,
    );
    // a.txt exists: a run that drops its observation as missing has stopped checking it.
    expect(outcome).toMatch(/^failed: .*a\.txt/);
  });

  it("BFS-51 AC17 harness: a failed mv after a good source read fails the run, it is no absent source", async () => {
    const { runSchedule } = await loadHarness();
    const { m } = staleMount({ mvFails: true });
    const events = [{ kind: "rename", from: "a.txt", to: "b.txt", delayMs: 0 }];
    const outcome = await runSchedule(m, 0, events).then(
      (r) => `passed: ${r.log.join("; ")}`,
      (e: unknown) => `failed: ${String(e)}`,
    );
    expect(outcome).not.toMatch(/skipped, a\.txt does not exist/);
    expect(outcome).toMatch(/^failed: .*mv failed/);
  });

  it("BFS-51 AC17 harness: a lost local version is not replaced by the bytes the mount shows", async () => {
    const { runSchedule } = await loadHarness();
    const { m } = staleMount({ losesWrite: "a.txt" });
    const events = [
      { kind: "write", path: "a.txt", delayMs: 0 },
      { kind: "rename", from: "a.txt", to: "b.txt", delayMs: 0 },
    ];
    const outcome = await runSchedule(m, 0, events).then(
      () => "passed",
      (e: unknown) => `failed: ${String(e)}`,
    );
    // The mount lost the local version and keeps no backup: the rename must not adopt "seed a".
    expect(outcome).toMatch(/^failed: .*not the local version/);
  });
});
