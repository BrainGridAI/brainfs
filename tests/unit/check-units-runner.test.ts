// The runner of scripts/check-units.mjs, driven in a child process with its unit files in a temp
// folder (CHECK_UNITS_DIR): the deadline, the unit lock, the env of a unit, the exit files.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { integrationFiles } from "../../scripts/check-units.mjs";

const runDirOf = (env: Record<string, string | undefined>) => {
  const out = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { runDir } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "scripts/check-units.mjs")).href)}; console.log(runDir());`,
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, KIT_SHARD_RUN: undefined, ...env },
      encoding: "utf8",
    },
  );
  return out.stdout.trim();
};

const ROOT = process.cwd();
const RUNNER = pathToFileURL(join(ROOT, "scripts/check-units.mjs")).href;

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "check-units-runner-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Result {
  exit: number;
  secs: number;
  locked?: boolean;
}

/** Runs `body` (an ES module body) with the runner's exports in scope; returns what it prints. */
function drive(body: string, env: Record<string, string> = {}): Record<string, Result> {
  const script = `import * as r from ${JSON.stringify(RUNNER)};\n${body}`;
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    env: { ...process.env, ...env, CHECK_UNITS_DIR: dir },
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(out.status, out.stderr).toBe(0);
  const last = out.stdout.trim().split("\n").at(-1) ?? "{}";
  return JSON.parse(last);
}

const node = JSON.stringify(process.execPath);

/**
 * The pid in a pid file of a test process. A pid of 0 or less names a process group of this
 * test (process.kill(0) signals the test runner's own group): the test fails before any kill.
 */
function pidIn(path: string): number {
  const pid = Number(readFileSync(path, "utf8"));
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`${path}: no pid in it`);
  return pid;
}

/** A script line that writes this process's pid to `path` whole (a rename): never an empty file. */
const writePid = (path: string) =>
  `require('fs').writeFileSync(${JSON.stringify(`${path}.tmp`)}, String(process.pid)); require('fs').renameSync(${JSON.stringify(`${path}.tmp`)}, ${JSON.stringify(path)});`;

/**
 * Eight racers take the lock at `lock` (a stale one) at one start time, report, and wait for the
 * `release` file. The first `crash` racers exit 5 before they report, the next `late` ones exit 4
 * right after they report. A racer that exits with no report writes the release, so the others
 * go. A racer that exits other than 0, or by a signal, is a failed result `got: -2 - exit`
 * (a signal counts as exit 128), also when its report was whole.
 */
async function race(lock: string, release: string, crash = 0, late = 0) {
  const ended = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], {
    encoding: "utf8",
  });
  writeFileSync(lock, ended.stdout);
  const at = Date.now() + 1500;
  let reported = 0;
  const racers = Array.from({ length: 8 }, (_, i) => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { lockUnit } from ${JSON.stringify(RUNNER)};
         while (Date.now() < ${at}) {}
         if (${i} < ${crash}) process.exit(5);
         const got = lockUnit("t:race");
         console.log(JSON.stringify({ pid: process.pid, got }));
         if (${i} >= ${crash} && ${i} < ${crash + late}) process.exit(4);
         const { existsSync } = await import("node:fs");
         const wait = setInterval(() => { if (existsSync(${JSON.stringify(release)})) clearInterval(wait); }, 20);
         setTimeout(() => process.exit(3), 20_000).unref();`,
      ],
      { cwd: ROOT, env: { ...process.env, CHECK_UNITS_DIR: dir } },
    );
    let out = "";
    child.stdout.on("data", (b) => {
      const first = !out.includes("\n");
      out += b;
      if (first && out.includes("\n") && ++reported === 8) writeFileSync(release, "");
    });
    return new Promise<{ pid: number; got: number | null }>((done) => {
      child.on("exit", (code) => {
        // A racer that failed before it reported lets the others go, and the round fails.
        if (!out.includes("\n")) writeFileSync(release, "");
        const failed = { pid: child.pid ?? 0, got: -2 - (code ?? 128) };
        if (code !== 0) return done(failed);
        try {
          done(JSON.parse(out.trim()));
        } catch {
          done(failed);
        }
      });
    });
  });
  return Promise.all(racers);
}

describe("the runner of the check run units", () => {
  it("at the deadline a unit that ignores SIGTERM is killed and no queued unit starts", () => {
    const started = Date.now();
    const results = drive(`
      const node = ${node};
      const list = [
        { id: "t:stubborn", phase: 1, lane: "a",
          argv: [node, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"] },
        { id: "t:queued", phase: 1, lane: "a", argv: [node, "-e", "0"] },
        { id: "t:later", phase: 2, lane: "a", argv: [node, "-e", "0"] },
      ];
      setTimeout(() => r.stopAll(300), 800);
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(Date.now() - started).toBeLessThan(20_000);
    // A unit ended by a signal fails; SIGTERM alone left it running.
    expect(results["t:stubborn"]?.exit).toBe(128);
    for (const id of ["t:queued", "t:later"]) {
      expect(results[id]?.exit, id).toBe(1);
      expect(readFileSync(join(dir, `${id}.log`), "utf8"), id).toContain("did not start");
    }
  });

  it("a unit that the deadline stops fails, even when it handles SIGTERM and exits 0", () => {
    const results = drive(`
      const list = [{ id: "t:polite", phase: 1, lane: "a",
        argv: [${node}, "-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"] }];
      setTimeout(() => r.stopAll(5000), 800);
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(results["t:polite"]?.exit).toBe(143);
    expect(readFileSync(join(dir, "t:polite.log"), "utf8")).toContain("the run stopped");
    // Its report fails too: a stopped run proves no test.
    expect(readFileSync(join(dir, "t:polite.xml"), "utf8")).toMatch(/failures="[1-9]/);
  });

  it("a queued unit of a stopped run keeps no report or errors of an earlier run", () => {
    writeFileSync(join(dir, "t:queued.xml"), '<testsuites tests="1" failures="0"/>\n');
    writeFileSync(join(dir, "t:queued.errors"), "an earlier error\n");
    const results = drive(`
      const node = ${node};
      const list = [
        { id: "t:slow", phase: 1, lane: "a", argv: [node, "-e", "setInterval(() => {}, 1000)"] },
        { id: "t:queued", phase: 1, lane: "a", argv: [node, "-e", "0"] },
      ];
      setTimeout(() => r.stopAll(300), 800);
      const snap = ${JSON.stringify(join(dir, "snap"))};
      const results = await r.runLanes(list, (unit) => r.snapshotUnit(unit.id, snap));
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(results["t:queued"]?.exit).toBe(1);
    const snap = join(dir, "snap");
    expect(existsSync(join(snap, "t:queued.errors"))).toBe(false);
    const report = readFileSync(join(snap, "t:queued.xml"), "utf8");
    // The case "exits 0" of this run fails; the passing report of the earlier run is gone.
    expect(report).not.toContain('failures="0"');
    expect(report).toContain('<testcase classname="t:queued" name="t:queued exits 0"><failure');
  });

  it("two builds at once each keep their own report in their own run folder", async () => {
    const build = (name: string, folder: string) =>
      new Promise<number | null>((done) => {
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { runBuild } from ${JSON.stringify(RUNNER)};
             const folder = ${JSON.stringify(join(dir, folder))};
             const { mkdirSync } = await import("node:fs");
             mkdirSync(folder, { recursive: true });
             const plan = [{ name: ${JSON.stringify(name)},
               argv: [process.execPath, "-e", "setTimeout(() => {}, 300)"] }];
             for (let i = 0; i < 5; i++) runBuild("integration", { lint: false, dir: folder, plan });`,
          ],
          { cwd: ROOT, env: { ...process.env, CHECK_UNITS_DIR: dir }, stdio: "ignore" },
        );
        child.on("exit", done);
      });
    expect(await Promise.all([build("step-one", "run-1"), build("step-two", "run-2")])).toEqual([
      0, 0,
    ]);
    const one = readFileSync(join(dir, "run-1", "integration:build.xml"), "utf8");
    const two = readFileSync(join(dir, "run-2", "integration:build.xml"), "utf8");
    expect(one).toContain('name="step-one"');
    expect(one).not.toContain("step-two");
    expect(two).toContain('name="step-two"');
    expect(two).not.toContain("step-one");
  }, 60_000);

  it("two runs by hand get folders of their own; the units of one shard run share its folder", () => {
    const hand = [runDirOf({}), runDirOf({})];
    expect(hand[0]).not.toBe(hand[1]);
    for (const path of hand) expect(path).toMatch(/run\/local-\d+-[0-9a-f]{16}$/);
    // A shard id that spells a run by hand ("local-<pid>") never takes the folder of that run.
    for (const path of hand) {
      const pid = /run\/local-(\d+)-/.exec(path)?.[1];
      expect(runDirOf({ KIT_SHARD_RUN: `local-${pid}` })).not.toBe(path);
    }
    expect(runDirOf({ KIT_SHARD_RUN: "s1" })).toBe(runDirOf({ KIT_SHARD_RUN: "s1" }));
  });

  it("two shard run ids never share a folder, and no id names the run folder or one above it", () => {
    const base = join(ROOT, ".kit/units/run");
    const ids = ["a:b", "a_b", "a/b", "a%3Ab", ".", "..", "run", "x y", "A", "a", "Run-1", "run-1"];
    const dirs = ids.map((id) => runDirOf({ KIT_SHARD_RUN: id }));
    // Distinct also on a disk that ignores case: "A" and "a" never share a folder.
    expect(new Set(dirs.map((d) => d.toLowerCase())).size).toBe(ids.length);
    for (const [i, path] of dirs.entries()) {
      // A plain folder name right under .kit/units/run, never the run folder or a parent of it.
      expect(path.startsWith(`${base}/`), ids[i]).toBe(true);
      expect(path.slice(base.length + 1), ids[i]).toMatch(/^shard-[^/]+$/);
    }
    // An empty id is refused: it names no shard run, and the call fails with the reason.
    const empty = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `import { runDir } from ${JSON.stringify(RUNNER)}; runDir();`],
      { cwd: ROOT, env: { ...process.env, KIT_SHARD_RUN: "" }, encoding: "utf8" },
    );
    expect(empty.status).not.toBe(0);
    expect(empty.stderr).toContain("KIT_SHARD_RUN is empty: name the shard run");
  });

  it("a unit ends when its whole process group is gone: no descendant writes after the lock frees", () => {
    const pidFile = join(dir, "late.pid");
    const late = join(dir, "late.writes");
    // The leader exits 0 at once and leaves a descendant in its group that keeps writing.
    // The pid file appears whole (a rename), so the leader never exits before the pid is in it.
    const descendant = `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid)); fs.renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)}); setInterval(() => fs.appendFileSync(${JSON.stringify(late)}, 'x'), 20)`;
    const leader = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' }); const fs = require('fs'); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(pidFile)})) { clearInterval(t); process.exit(0); } }, 10)`;
    const results = drive(`
      const list = [{ id: "t:orphan", phase: 1, lane: "a", argv: [${node}, "-e", ${JSON.stringify(leader)}] }];
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(results["t:orphan"]?.exit).toBe(0);
    const pid = pidIn(pidFile);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    expect(alive).toBe(false);
    // The lock is free, and nothing writes any more.
    expect(existsSync(join(dir, "t:orphan.lock"))).toBe(false);
    const size = existsSync(late) ? readFileSync(late, "utf8").length : 0;
    spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 200)"]);
    expect(existsSync(late) ? readFileSync(late, "utf8").length : 0).toBe(size);
  });

  it("a unit left by a supervisor that got SIGKILL never writes into the files of a later run", async () => {
    const leaderPid = join(dir, "leader.pid");
    // Run 1: the unit's leader writes to its log and errors file without end.
    const leader = `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(`${leaderPid}.tmp`)}, String(process.pid)); fs.renameSync(${JSON.stringify(`${leaderPid}.tmp`)}, ${JSON.stringify(leaderPid)}); setInterval(() => { console.log('run 1'); fs.appendFileSync(process.env.KIT_UNIT_ERRORS, 'run 1\\n'); }, 20)`;
    const first = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import * as r from ${JSON.stringify(RUNNER)};
         await r.runLanes([{ id: "t:left", phase: 1, lane: "a", argv: [${node}, "-e", ${JSON.stringify(leader)}] }]);`,
      ],
      { cwd: ROOT, env: { ...process.env, CHECK_UNITS_DIR: dir }, stdio: "ignore" },
    );
    let pid = 0;
    try {
      for (let i = 0; i < 300 && !existsSync(leaderPid); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      pid = pidIn(leaderPid);
      // The supervisor dies at once; the unit's process group lives on.
      first.kill("SIGKILL");
      await new Promise((r) => first.once("exit", r));
      // Run 2 takes the stale lock and runs the unit again.
      const results = drive(`
        const results = await r.runLanes([{ id: "t:left", phase: 1, lane: "a", argv: [${node}, "-e", "console.log('run 2')"] }]);
        console.log(JSON.stringify(Object.fromEntries(results)));
      `);
      expect(results["t:left"]?.exit).toBe(0);
      await new Promise((r) => setTimeout(r, 200));
      const log = readFileSync(join(dir, "t:left.log"), "utf8");
      expect(log).toContain("run 2");
      expect(log).not.toContain("run 1");
      expect(existsSync(join(dir, "t:left.errors"))).toBe(false);
    } finally {
      if (pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // the group already ended
        }
      }
    }
  });

  it("a start stops only a live supervisor that has not finished, never a process with its old pid", async () => {
    const hold = "setInterval(() => {}, 1000)";
    const mine = join(dir, "run", "shard-mine");
    const theirs = join(dir, "run", "shard-theirs");
    mkdirSync(mine, { recursive: true });
    const token = "0123456789abcdef0123456789abcdef";
    writeFileSync(join(mine, "serve.token"), `${token}\n`);
    const serve = (run: string, with_ = token) =>
      spawn(
        process.execPath,
        ["-e", hold, "scripts/check-units.mjs", "serve", "mac", "1", with_, run],
        { stdio: "ignore" },
      );
    const other = spawn(process.execPath, ["-e", hold], { stdio: "ignore" });
    const own = serve(mine);
    const another = serve(theirs);
    // `lstart` counts seconds: the process that takes the old pid starts in a later second.
    await new Promise((r) => setTimeout(r, 1100));
    const later = serve(mine);
    // The same second as the supervisor and its command line, with another token.
    const forged = serve(mine, "fedcba9876543210fedcba9876543210");
    try {
      const seen = drive(`
        const { writeFileSync } = await import("node:fs");
        writeFileSync(${JSON.stringify(join(mine, "serve.started"))}, r.startOf(${own.pid}) + "\\n");
        const at = (pid) => r.isSupervisor(pid, ${JSON.stringify(mine)});
        // The forged process with the start time kept: only its token tells it apart.
        writeFileSync(${JSON.stringify(join(mine, "serve.started"))}, r.startOf(${forged.pid}) + "\\n");
        const forged = at(${forged.pid});
        writeFileSync(${JSON.stringify(join(mine, "serve.started"))}, r.startOf(${own.pid}) + "\\n");
        console.log(JSON.stringify({ other: at(${other.pid}), another: at(${another.pid}), later: at(${later.pid}), own: at(${own.pid}), forged }));
      `) as unknown as Record<string, boolean>;
      // A process that got the pid later, with the same command line or not, or the supervisor
      // of another shard run, is not the supervisor that this run's start spawned.
      expect(seen).toEqual({
        other: false,
        another: false,
        later: false,
        own: true,
        forged: false,
      });
    } finally {
      for (const p of [other, own, another, later, forged]) p.kill("SIGKILL");
    }
    const source = readFileSync(join(ROOT, "scripts/check-units.mjs"), "utf8");
    // The supervisor carries its run folder last on its command line, and its start keeps the
    // supervisor's start time.
    expect(source).toContain('"serve", group, String(deadlineMs), token, dir],');
    expect(source).toContain(
      'writeFileSync(join(dir, "serve.started"), `$' + "{startOf(child.pid)}\\n`);",
    );
    // A supervisor that wrote serve.done ended: a start sends no signal to its old pid.
    expect(source).toContain(
      'if (old && !existsSync(join(dir, "serve.done")) && isSupervisor(old, dir)) {',
    );
  });

  it("a restart with a stale serve.pid leaves the process that got that pid, and its group, alive", () => {
    // The driver is a run by hand: its run folder is its own. Each victim leads a process group
    // and carries the command line of this run's supervisor; serve.pid names it.
    const seen = drive(`
      const { spawn } = await import("node:child_process");
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const dir = r.runDir();
      const hold = "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)";
      const token = "0123456789abcdef0123456789abcdef";
      const victim = (t = token) => spawn(process.execPath, ["-e", hold, "scripts/check-units.mjs", "serve", "integration", "1", t, dir], { detached: true, stdio: "ignore" });
      const alive = (pid) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
      const gone = async (pid) => { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((t) => setTimeout(t, 20)); return !alive(pid); };
      const restart = async (pid, started) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "serve.pid"), pid + "\\n");
        writeFileSync(join(dir, "serve.started"), started + "\\n");
        writeFileSync(join(dir, "serve.token"), token + "\\n");
        return r.commandStart("integration", { lint: false, plan: [] });
      };
      const reused = victim();
      const own = victim();
      // Same start time and command line as the supervisor, but not its token: a process that
      // took the pid in the same second.
      const forged = victim("fedcba9876543210fedcba9876543210");
      await new Promise((t) => setTimeout(t, 300));
      // The supervisor that serve.pid named started earlier: the process with its pid now is
      // another one, though its command line is the same.
      await restart(reused.pid, "Mon Jan  1 00:00:00 2024");
      const reusedLives = !(await gone(reused.pid)) || alive(reused.pid);
      await restart(forged.pid, r.startOf(forged.pid));
      const forgedLives = !(await gone(forged.pid)) || alive(forged.pid);
      // The live supervisor that this run's start spawned: the restart stops it.
      await restart(own.pid, r.startOf(own.pid));
      const ownGone = await gone(own.pid);
      for (const p of [reused, own, forged]) { try { process.kill(-p.pid, "SIGKILL"); } catch {} }
      console.log(JSON.stringify({ reusedLives, forgedLives, ownGone }));
    `) as unknown as Record<string, boolean>;
    expect(seen).toEqual({ reusedLives: true, forgedLives: true, ownGone: true });
  });

  it("a restart removes the run folder only after the old supervisor's group is gone", () => {
    // The old supervisor ignores SIGTERM, as one that still publishes a result can; after the
    // grace time it gets SIGKILL, and only then does the start make the new run folder.
    const seen = drive(`
      const { spawn } = await import("node:child_process");
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const dir = r.runDir();
      const token = "0123456789abcdef0123456789abcdef";
      const stubborn = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
      const old = spawn(process.execPath, ["-e", stubborn, "scripts/check-units.mjs", "serve", "integration", "1", token, dir], { detached: true, stdio: "ignore" });
      await new Promise((t) => setTimeout(t, 300));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "serve.pid"), old.pid + "\\n");
      writeFileSync(join(dir, "serve.started"), r.startOf(old.pid) + "\\n");
      writeFileSync(join(dir, "serve.token"), token + "\\n");
      const alive = (pid) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
      const at = Date.now();
      await r.commandStart("integration", { lint: false, plan: [], graceMs: 400 });
      const waited = Date.now() - at;
      const oldLives = alive(old.pid);
      try { process.kill(-old.pid, "SIGKILL"); } catch {}
      console.log(JSON.stringify({ oldLives, waitedGrace: waited >= 400 }));
    `) as unknown as Record<string, boolean>;
    expect(seen).toEqual({ oldLives: false, waitedGrace: true });
    const source = readFileSync(join(ROOT, "scripts/check-units.mjs"), "utf8");
    // A supervisor that a later start replaced writes no result into the new run folder.
    expect(source).toContain('const owns = () => keptIn(dir, "serve.token") === token;');
    expect(source).toContain('if (keptIn(dir, "serve.token") !== token) return false;');
  });

  it("two starts with one shard id never build at once: the second waits for the first", async () => {
    const steps = join(dir, "steps.log");
    // The build step logs its start and end, takes 500 ms, and fails: no supervisor starts.
    const step = `const { appendFileSync } = require("fs"); appendFileSync(${JSON.stringify(steps)}, "in\\n"); const t = Date.now() + 500; while (Date.now() < t) {} appendFileSync(${JSON.stringify(steps)}, "out\\n"); process.exit(1);`;
    const start = () =>
      new Promise<number | null>((done) => {
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import * as r from ${JSON.stringify(RUNNER)};
             const plan = [{ name: "slow", argv: [process.execPath, "-e", ${JSON.stringify(step)}] }];
             process.exit(await r.commandStart("integration", { lint: false, plan }));`,
          ],
          {
            cwd: ROOT,
            env: { ...process.env, CHECK_UNITS_DIR: dir, KIT_SHARD_RUN: "t-overlap" },
            stdio: "ignore",
          },
        );
        child.on("exit", (code) => done(code));
      });
    const codes = await Promise.all([start(), start()]);
    expect(codes).toEqual([1, 1]);
    expect(readFileSync(steps, "utf8")).toBe("in\nout\nin\nout\n");
  }, 30_000);

  it("a unit reads its result under the start lock: a restart never swaps the folder mid-read", () => {
    // A restart holds the start lock and replaces the folder: the old exit file goes, a new log
    // and exit file come. The unit waits for the lock and then takes the new run's result whole.
    const seen = drive(`
      const { spawn } = await import("node:child_process");
      const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
      const { basename, join } = await import("node:path");
      const dir = r.runDir();
      const token = "0123456789abcdef0123456789abcdef";
      const sup = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "scripts/check-units.mjs", "serve", "integration", "1", token, dir], { detached: true, stdio: "ignore" });
      await new Promise((t) => setTimeout(t, 300));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "serve.pid"), sup.pid + "\\n");
      writeFileSync(join(dir, "serve.started"), r.startOf(sup.pid) + "\\n");
      writeFileSync(join(dir, "serve.token"), token + "\\n");
      writeFileSync(join(dir, "t:u.exit"), "0\\n");
      writeFileSync(join(dir, "t:u.log"), "old run\\n");
      // The restart: a live process holds the start lock of this folder.
      const holder = spawn(process.execPath, ["--input-type=module", "-e", "import { lockUnit } from " + JSON.stringify(${JSON.stringify(RUNNER)}) + "; lockUnit(" + JSON.stringify("start-" + basename(dir)) + "); setInterval(() => {}, 1000);"], { env: process.env, stdio: "ignore" });
      await new Promise((t) => setTimeout(t, 500));
      let lines = "";
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (s) => { lines += s; return true; };
      const at = Date.now();
      const taken = r.takeResult(dir, "t:u").then((exit) => ({ exit, ms: Date.now() - at }));
      await new Promise((t) => setTimeout(t, 300));
      rmSync(join(dir, "t:u.exit"));
      writeFileSync(join(dir, "t:u.log"), "new run\\n");
      await new Promise((t) => setTimeout(t, 300));
      writeFileSync(join(dir, "t:u.exit"), "7\\n");
      await new Promise((t) => setTimeout(t, 300));
      holder.kill("SIGKILL");
      const got = await taken;
      process.stdout.write = write;
      for (const p of [sup]) { try { process.kill(-p.pid, "SIGKILL"); } catch {} }
      console.log(JSON.stringify({ exit: got.exit, waited: got.ms >= 800, log: lines.trim() }));
    `) as unknown as Record<string, unknown>;
    expect(seen).toEqual({ exit: 7, waited: true, log: "new run" });
  });

  it("a supervisor checks its token and publishes under the start lock, so a restart wins", () => {
    // A start holds the lock and gives the folder a new token. The old supervisor's result
    // waits for the lock, then finds the token gone and writes nothing.
    const seen = drive(`
      const { spawn } = await import("node:child_process");
      const { existsSync, mkdirSync, writeFileSync } = await import("node:fs");
      const { basename, join } = await import("node:path");
      const dir = r.runDir();
      mkdirSync(dir, { recursive: true });
      const token = "0123456789abcdef0123456789abcdef";
      writeFileSync(join(dir, "serve.token"), token + "\\n");
      const holder = spawn(process.execPath, ["--input-type=module", "-e", "import { lockUnit } from " + JSON.stringify(${JSON.stringify(RUNNER)}) + "; lockUnit(" + JSON.stringify("start-" + basename(dir)) + "); setInterval(() => {}, 1000);"], { env: process.env, stdio: "ignore" });
      await new Promise((t) => setTimeout(t, 500));
      const unit = { id: "t:pub" };
      const old = r.publishResult(dir, token, unit, { exit: 0, locked: true });
      await new Promise((t) => setTimeout(t, 300));
      const earlyExit = existsSync(join(dir, "t:pub.exit"));
      writeFileSync(join(dir, "serve.token"), "fedcba9876543210fedcba9876543210\\n");
      holder.kill("SIGKILL");
      const published = await old;
      const lateExit = existsSync(join(dir, "t:pub.exit"));
      // The owner of the folder publishes.
      const own = await r.publishResult(dir, "fedcba9876543210fedcba9876543210", unit, { exit: 1, locked: true });
      console.log(JSON.stringify({ earlyExit, published, lateExit, own, exit: existsSync(join(dir, "t:pub.exit")) }));
    `) as unknown as Record<string, boolean>;
    expect(seen).toEqual({
      earlyExit: false,
      published: false,
      lateExit: false,
      own: true,
      exit: true,
    });
  });

  it("a lock that names a live pid which started after the lock is stale, and is taken", () => {
    const seen = drive(`
      const { spawn } = await import("node:child_process");
      const { utimesSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const lock = join(process.env.CHECK_UNITS_DIR, "t:stale-pid.lock");
      const hold = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      await new Promise((t) => setTimeout(t, 300));
      // The lock of a holder that died an hour ago; its pid now names the live process.
      writeFileSync(lock, hold.pid + "\\n");
      const hourAgo = new Date(Date.now() - 3600_000);
      utimesSync(lock, hourAgo, hourAgo);
      const reused = r.lockUnit("t:stale-pid");
      r.unlockUnit("t:stale-pid");
      // A lock that the live process wrote after it started: it holds the lock.
      writeFileSync(lock, hold.pid + "\\n");
      const live = r.lockUnit("t:stale-pid");
      hold.kill("SIGKILL");
      console.log(JSON.stringify({ reused, live: live === hold.pid }));
    `) as unknown as Record<string, unknown>;
    expect(seen).toEqual({ reused: null, live: true });
  });

  it("a wait for a start lock that looks held ends with an error at its deadline", () => {
    const seen = drive(`
      const { spawn } = await import("node:child_process");
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { basename, join } = await import("node:path");
      const dir = r.runDir();
      mkdirSync(dir, { recursive: true });
      const lock = join(process.env.CHECK_UNITS_DIR, "start-" + basename(dir) + ".lock");
      const hold = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      await new Promise((t) => setTimeout(t, 300));
      // A live pid that the lock names, in the second of the lock: it looks like the holder.
      writeFileSync(lock, hold.pid + "\\n");
      const wait = async (fn) => {
        const at = Date.now();
        try {
          await fn();
          return { threw: false };
        } catch (err) {
          return { threw: /still held/.test(err.message), fast: Date.now() - at < 3000 };
        }
      };
      const start = await wait(() => r.withStartLock(dir, () => 0, 500));
      writeFileSync(join(dir, "serve.pid"), process.pid + "\\n");
      writeFileSync(join(dir, "u.exit"), "0\\n");
      const take = await wait(() => r.takeResult(dir, "u", 500));
      hold.kill("SIGKILL");
      console.log(JSON.stringify({ start, take }));
    `) as unknown as Record<string, unknown>;
    expect(seen).toEqual({ start: { threw: true, fast: true }, take: { threw: true, fast: true } });
  });

  it("a take mutex that names a reused live pid, or no pid, is stale, and the lock is taken", () => {
    const seen = drive(`
      const { spawn } = await import("node:child_process");
      const { utimesSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const mutex = join(process.env.CHECK_UNITS_DIR, "t:mutex.lock.take");
      const hold = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      await new Promise((t) => setTimeout(t, 300));
      const old = new Date(Date.now() - 3600_000);
      const take = (text) => {
        writeFileSync(mutex, text);
        utimesSync(mutex, old, old);
        const at = Date.now();
        const got = r.lockUnit("t:mutex");
        r.unlockUnit("t:mutex");
        return { got, fast: Date.now() - at < 1500 };
      };
      // The mutex of a taker that died an hour ago, whose pid now names a live process.
      const reused = take(hold.pid + "\\n");
      // A cut mutex with no pid in it.
      const empty = take("");
      hold.kill("SIGKILL");
      console.log(JSON.stringify({ reused, empty }));
    `) as unknown as Record<string, unknown>;
    expect(seen).toEqual({ reused: { got: null, fast: true }, empty: { got: null, fast: true } });
  });

  it("a unit waits on its supervisor only while that supervisor runs, never on a reused pid", () => {
    const seen = drive(`
      const { spawn } = await import("node:child_process");
      const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const dir = r.runDir();
      const token = "0123456789abcdef0123456789abcdef";
      const hold = "setInterval(() => {}, 1000)";
      const sup = spawn(process.execPath, ["-e", hold, "scripts/check-units.mjs", "serve", "integration", "1", token, dir], { detached: true, stdio: "ignore" });
      const other = spawn(process.execPath, ["-e", hold], { detached: true, stdio: "ignore" });
      await new Promise((t) => setTimeout(t, 300));
      const files = (pid, done) => {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "serve.pid"), pid + "\\n");
        writeFileSync(join(dir, "serve.started"), r.startOf(pid) + "\\n");
        writeFileSync(join(dir, "serve.token"), token + "\\n");
        if (done) writeFileSync(join(dir, "serve.done"), "done\\n");
      };
      const timed = async () => {
        const at = Date.now();
        const got = await Promise.race([r.servedResult(dir, "t:u", 50), new Promise((t) => setTimeout(() => t("hangs"), 3000))]);
        return { got, fast: Date.now() - at < 2000 };
      };
      // A retry after the result was read: the supervisor wrote serve.done and its pid lives on.
      files(sup.pid, true);
      const afterDone = await timed();
      // serve.pid names a live process that is not this run's supervisor.
      files(other.pid, false);
      const reused = await timed();
      // The supervisor runs and writes the exit file later: the unit waits for it.
      files(sup.pid, false);
      setTimeout(() => writeFileSync(join(dir, "t:u.exit"), "0\\n"), 300);
      const waits = await timed();
      for (const p of [sup, other]) { try { process.kill(-p.pid, "SIGKILL"); } catch {} }
      console.log(JSON.stringify({ afterDone, reused, waits }));
    `) as unknown as Record<string, unknown>;
    expect(seen).toEqual({
      afterDone: { got: false, fast: true },
      reused: { got: false, fast: true },
      waits: { got: true, fast: true },
    });
  });

  it("at the stop a descendant that ignores SIGTERM gets SIGKILL, also after its leader exits", () => {
    const pidFile = join(dir, "descendant.pid");
    // The leader starts a descendant in its process group that ignores SIGTERM, then exits on
    // SIGTERM itself; the stop must still reach the descendant.
    const descendant = `process.on('SIGTERM', () => {}); ${writePid(pidFile)} setInterval(() => {}, 1000)`;
    const leader = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' }); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)`;
    const results = drive(`
      const list = [{ id: "t:leader", phase: 1, lane: "a", argv: [${node}, "-e", ${JSON.stringify(leader)}] }];
      setTimeout(() => r.stopAll(500), 1500);
      const results = await r.runLanes(list);
      await r.stopDone();
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(results["t:leader"]?.exit).toBe(143);
    const pid = pidIn(pidFile);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    expect(alive).toBe(false);
  });

  it("both mount-auto-save transports run without BRAINFS_TEST_BUILD and with their transport", () => {
    const results = drive(
      `
      const node = ${node};
      const print = "console.log('build=' + (process.env.BRAINFS_TEST_BUILD ?? 'unset') + ' transport=' + process.env.BRAINFS_MOUNT_TRANSPORT)";
      const list = r.units()
        .filter((u) => u.id === "int:fuse-linux" || u.id === "int:nfs-mac")
        .map((u) => ({ ...u, project: undefined, argv: [node, "-e", print] }));
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `,
      { BRAINFS_TEST_BUILD: "1" },
    );
    expect(Object.keys(results).sort()).toEqual(["int:fuse-linux", "int:nfs-mac"]);
    expect(readFileSync(join(dir, "int:fuse-linux.log"), "utf8")).toContain(
      "build=unset transport=fuse3",
    );
    expect(readFileSync(join(dir, "int:nfs-mac.log"), "utf8")).toContain(
      "build=unset transport=nfs3",
    );
  });

  it("a unit that another live run holds does not start and leaves that run's files alone", () => {
    writeFileSync(join(dir, "t:held.lock"), `${process.pid}\n`);
    writeFileSync(join(dir, "t:held.xml"), "OTHER REPORT");
    writeFileSync(join(dir, "t:held.log"), "OTHER LOG");
    const results = drive(`
      const list = [{ id: "t:held", phase: 1, lane: "a", argv: [${node}, "-e", "0"] }];
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(results["t:held"]).toMatchObject({ exit: 1, locked: true });
    expect(readFileSync(join(dir, "t:held.xml"), "utf8")).toBe("OTHER REPORT");
    expect(readFileSync(join(dir, "t:held.log"), "utf8")).toBe("OTHER LOG");
  });

  it("the lock holds while the run reads the unit's files: a second run then does not start", () => {
    const second = `
      const list = [{ id: "t:read", phase: 1, lane: "a", argv: [${node}, "-e", "console.log('B-OUT')"] }];
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `;
    const results = drive(`
      import { spawnSync } from "node:child_process";
      import { readFileSync } from "node:fs";
      const list = [{ id: "t:read", phase: 1, lane: "a", argv: [${node}, "-e", "console.log('A-OUT')"] }];
      let seen = null;
      const results = await r.runLanes(list, () => {
        // The unit ended; this run reads its files now. A second run starts in the meantime.
        const b = spawnSync(process.execPath, ["--input-type=module", "-e",
          ${JSON.stringify(`import * as r from ${JSON.stringify(RUNNER)};`)} + ${JSON.stringify(second)}],
          { env: process.env, encoding: "utf8" });
        seen = { b: JSON.parse(b.stdout.trim().split("\\n").at(-1)),
          log: readFileSync(process.env.CHECK_UNITS_DIR + "/t:read.log", "utf8") };
      });
      console.log(JSON.stringify({ ...Object.fromEntries(results), seen }));
    `);
    const seen = (results as unknown as { seen: { b: Record<string, Result>; log: string } }).seen;
    expect(seen.b["t:read"]).toMatchObject({ exit: 1, locked: true });
    expect(seen.log).toContain("A-OUT");
    expect(seen.log).not.toContain("B-OUT");
    expect(results["t:read"]?.exit).toBe(0);
    // Read: the lock is free again.
    expect(existsSync(join(dir, "t:read.lock"))).toBe(false);
  });

  it("two runs by hand, one after the other: the later run leaves the earlier run's record whole", () => {
    const byHand = (out: string, folder: string) =>
      drive(`
        const list = [{ id: "t:hand", phase: 1, lane: "a",
          argv: [${node}, "-e", "console.log('${out}'); process.exit(${out === "A-OUT" ? 0 : 3})"] }];
        const exit = await r.runByHand("integration", list, { dir: ${JSON.stringify(join(dir, folder))}, plan: [] });
        console.log(JSON.stringify({ exit }));
      `);
    expect(byHand("A-OUT", "hand-a")).toEqual({ exit: 0 });
    expect(byHand("B-OUT", "hand-b")).toEqual({ exit: 1 });
    // The shared files hold the later run; the folder of the earlier run still holds its own.
    expect(readFileSync(join(dir, "t:hand.log"), "utf8")).toContain("B-OUT");
    const first = readFileSync(join(dir, "hand-a", "t:hand.log"), "utf8");
    expect(first).toContain("A-OUT");
    expect(first).not.toContain("B-OUT");
    expect(readFileSync(join(dir, "hand-a", "t:hand.xml"), "utf8")).not.toContain("<failure");
    expect(readFileSync(join(dir, "hand-b", "t:hand.xml"), "utf8")).toContain("<failure");
    expect(existsSync(join(dir, "hand-a", "integration:build.xml"))).toBe(true);
  });

  it("a unit run alone keeps its record in its own folder and gives the kit that copy", () => {
    const alone = (out: string, folder: string) =>
      drive(
        `
        const unit = { id: "t:alone", group: "integration", phase: 1, lane: "a",
          argv: [${node}, "-e", "console.log('${out}'); process.exit(${out === "A-OUT" ? 0 : 3})"] };
        const exit = await r.runAlone(unit, { dir: ${JSON.stringify(join(dir, folder))}, plan: [] });
        console.log(JSON.stringify({ exit }));
      `,
        { KIT_UNIT_REPORT: join(dir, `${folder}-kit.xml`) },
      );
    expect(alone("A-OUT", "alone-a")).toEqual({ exit: 0 });
    expect(alone("B-OUT", "alone-b")).toEqual({ exit: 3 });
    expect(readFileSync(join(dir, "t:alone.log"), "utf8")).toContain("B-OUT");
    const first = readFileSync(join(dir, "alone-a", "t:alone.log"), "utf8");
    expect(first).toContain("A-OUT");
    expect(first).not.toContain("B-OUT");
    // The kit's copy of each run is the report of that run.
    expect(readFileSync(join(dir, "alone-a-kit.xml"), "utf8")).not.toContain("<failure");
    expect(readFileSync(join(dir, "alone-b-kit.xml"), "utf8")).toContain("<failure");
    expect(existsSync(join(dir, "alone-a", "integration:build.xml"))).toBe(true);
    expect(existsSync(join(dir, "t:alone.lock"))).toBe(false);
  });

  it("the kit's consumer gets the snapshot of its run, not the shared files a later run rewrote", () => {
    const run = join(dir, "run", "shard-1");
    const target = join(dir, "kit-report.xml");
    drive(`
      const list = [{ id: "t:snap", phase: 1, lane: "a", argv: [${node}, "-e", "console.log('A-OUT')"] }];
      await r.runLanes(list, (unit) => r.snapshotUnit(unit.id, ${JSON.stringify(run)}));
      console.log("{}");
    `);
    // A later run rewrites the shared files before the consumer reads.
    writeFileSync(join(dir, "t:snap.xml"), "B REPORT");
    writeFileSync(join(dir, "t:snap.log"), "B LOG");
    drive(`
      r.copyReport("t:snap", ${JSON.stringify(run)}, { KIT_UNIT_REPORT: ${JSON.stringify(target)} });
      console.log("{}");
    `);
    expect(readFileSync(target, "utf8")).toContain('name="t:snap"');
    expect(readFileSync(join(run, "t:snap.log"), "utf8")).toContain("A-OUT");
  });

  it("the lock of a run that ended is stale: the unit runs and frees its lock", () => {
    const ended = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], {
      encoding: "utf8",
    });
    writeFileSync(join(dir, "t:stale.lock"), ended.stdout);
    const results = drive(`
      const list = [{ id: "t:stale", phase: 1, lane: "a", argv: [${node}, "-e", "0"] }];
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(results["t:stale"]?.exit).toBe(0);
    expect(existsSync(join(dir, "t:stale.lock"))).toBe(false);
  });

  it("racers on one stale lock: exactly one takes it, and every other one names that holder", async () => {
    const lock = join(dir, "t:race.lock");
    const runs = Array.from({ length: 5 }, () => 0);
    for (const round of runs.keys()) {
      const seen = await race(lock, join(dir, `release-${round}`));
      expect(
        seen.filter((s) => s.got !== null && s.got < 0),
        `round ${round}: every racer reports`,
      ).toEqual([]);
      const winners = seen.filter((s) => s.got === null);
      expect(winners, `round ${round}`).toHaveLength(1);
      const winner = winners[0]?.pid;
      for (const s of seen) if (s.got !== null) expect(s.got).toBe(winner);
      expect(readFileSync(lock, "utf8").trim()).toBe(String(winner));
      runs[round] = winner ?? 0;
    }
    expect(runs.every((pid) => pid > 0)).toBe(true);
  }, 60_000);

  it("a racer that exits before it reports fails the round at once and lets every other racer go", async () => {
    const release = join(dir, "release-crash");
    const at = Date.now();
    const seen = await race(join(dir, "t:race.lock"), release, 1);
    // The round ends long before the 20 s exit timer of a racer that waits for the release.
    expect(Date.now() - at).toBeLessThan(10_000);
    expect(existsSync(release)).toBe(true);
    // The racer that crashed is a failed result (exit 5), not a parse error, and the rest report.
    expect(seen.filter((s) => s.got !== null && s.got < 0).map((s) => s.got)).toEqual([-7]);
    expect(seen.filter((s) => s.got === null || s.got > 0)).toHaveLength(7);
  }, 30_000);

  it("a racer that fails after a whole report is a failed result, not its report", async () => {
    const seen = await race(join(dir, "t:race.lock"), join(dir, "release-late"), 0, 1);
    // The racer that exits 4 after it reported: -6. The other seven report and exit 0.
    expect(seen.filter((s) => s.got !== null && s.got < 0).map((s) => s.got)).toEqual([-6]);
    expect(seen.filter((s) => s.got === null || s.got > 0)).toHaveLength(7);
  }, 30_000);

  it("a pid file with no pid above 0 is refused before any signal", () => {
    const path = join(dir, "x.pid");
    for (const text of ["", "0", "-5", "abc", "12.5", " "]) {
      writeFileSync(path, text);
      expect(() => pidIn(path), JSON.stringify(text)).toThrow("no pid in it");
    }
    writeFileSync(path, "123\n");
    expect(pidIn(path)).toBe(123);
  });

  it("a reader of a file that writeWhole rewrites sees the whole text or no file, never a part", async () => {
    const path = join(dir, "u.exit");
    const text = `${"7".repeat(1 << 20)}\n`;
    const writer = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { writeWhole } from ${JSON.stringify(RUNNER)};
         const text = "7".repeat(1 << 20) + "\\n";
         for (let i = 0; i < 300; i++) writeWhole(${JSON.stringify(path)}, text);`,
      ],
      { cwd: ROOT, env: { ...process.env, CHECK_UNITS_DIR: dir }, stdio: "ignore" },
    );
    let done = false;
    let code: number | null = null;
    writer.on("exit", (c) => {
      code = c;
      done = true;
    });
    let whole = 0;
    const parts: number[] = [];
    while (!done) {
      if (existsSync(path)) {
        try {
          const seen = readFileSync(path, "utf8");
          if (seen === text) whole++;
          else parts.push(seen.length);
        } catch {
          // renamed away between the check and the read
        }
      }
      await new Promise((r) => setImmediate(r));
    }
    // The writer did all its writes, and the file it left is the whole text.
    expect(code).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(parts).toEqual([]);
    expect(whole).toBeGreaterThan(0);
  });

  it("the integration files include nested folders and leave out what vitest skips and the e2e file", () => {
    const root = join(dir, "repo");
    const base = join(root, "tests/integration");
    mkdirSync(join(base, "nested/deeper"), { recursive: true });
    mkdirSync(join(base, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(base, "nested/target"), { recursive: true });
    for (const name of [
      "a.test.ts",
      "nested/b.test.ts",
      "nested/deeper/c.test.ts",
      "nested/helper.ts",
      "node_modules/pkg/d.test.ts",
      "nested/target/example.test.ts",
      "cloud-sandboxes.test.ts",
    ]) {
      writeFileSync(join(base, name), "");
    }
    expect(integrationFiles(root)).toEqual([
      "tests/integration/a.test.ts",
      "tests/integration/nested/b.test.ts",
      "tests/integration/nested/deeper/c.test.ts",
    ]);
  });
});
