#!/usr/bin/env node
// The test units of the integration run and of the console e2e run, after one shared build.
//
//   node scripts/check-units.mjs run <group> [<unit id> ...]
//     Builds once, then runs the units of the group (or the named ones). Each unit writes its
//     JUnit report to .kit/units/<id>.xml and its log to .kit/units/<id>.log. The units of one
//     phase run at the same time, one lane each against the one test Postgres; the units of one
//     lane run one after another. Exits 1 when the build or a unit fails.
//   node scripts/check-units.mjs start <group> [--lint]
//     The `<group>:build` unit of a kit check run (scripts/kit-units.mjs). It builds once; with
//     KIT_SHARD_RUN set it then starts a supervisor that runs the units of the group in their
//     lanes, in the background of the shard.
//   node scripts/check-units.mjs unit <id>
//     The `<id>` unit of a kit check run. It waits for the supervisor's result of the unit, prints
//     its log and copies its report to KIT_UNIT_REPORT. With no supervisor it builds and runs the
//     unit itself.
//   node scripts/check-units.mjs list
//     The groups and units as JSON.
//
// A unit with `release: true` runs in a release run only: KIT_RELEASE_TREE=1, or a detached head
// (`kit release worktree` checks out one). Every other run leaves it out and says so.
//
// The kit runs the Mac units of a shard one after another, in list order. The supervisor lets the
// units of one shared build run at the same time and still gives each unit its own command, exit
// and report.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
// CHECK_UNITS_DIR moves the unit files for a test of the runner only; the kit reads .kit/units.
const UNITS_DIR = process.env.CHECK_UNITS_DIR
  ? resolve(process.env.CHECK_UNITS_DIR)
  : join(ROOT, ".kit/units");
const INTEGRATION_DIR = "tests/integration";

/** A test file of tests/integration, by its name without `.test.ts`. */
const file = (name) => `${INTEGRATION_DIR}/${name}.test.ts`;

/** The console e2e file: the e2e project runs it, the integration project leaves it out. */
export const E2E_FILE = file("cloud-sandboxes");

/** The integration files of each named unit. int:pg-core takes every file no unit names. */
const INTEGRATION_FILES = {
  "int:rls": [
    "postgres-rls",
    "rls-catalog",
    "commit-model-rls",
    "commit-rls-branches",
    "rls-switch-stale-store",
    "rls-off-inline-sql",
  ],
  "int:model": ["commit-model", "fault-runs", "sql-twins", "testing-subpath", "seeded-bugs"],
  // mount-auto-save runs twice: here with FUSE3 only, in int:nfs-mac with NFSv3 only.
  "int:fuse-linux": ["mount-auto-save", "mount-posix-flags", "mount-schedules", "posix"],
  "int:nfs-mac": ["mount-auto-save"],
  // vitest.config.ts: perf-and-battle never shares the server with another file.
  "int:perf": ["perf-and-battle"],
  // The W1 wall-time ratio of the blob pins benchmark: it runs with no other unit.
  "int:bench": ["blob-pins-bench"],
};

// The folders that the integration project of vitest.config.ts excludes at any depth.
export const SKIPPED_DIRS = ["node_modules", "target"];

/**
 * Every test file under tests/integration, in subfolders too (as the include glob of
 * vitest.config.ts), but the console e2e file and the folders vitest skips, sorted.
 */
export function integrationFiles(root = ROOT) {
  return readdirSync(join(root, INTEGRATION_DIR), { recursive: true })
    .map((name) => String(name).split("\\").join("/"))
    .filter((name) => name.endsWith(".test.ts"))
    .filter((name) => !name.split("/").some((part) => SKIPPED_DIRS.includes(part)))
    .map((name) => `${INTEGRATION_DIR}/${name}`)
    .filter((path) => path !== E2E_FILE)
    .sort();
}

function pgCoreFiles() {
  const named = new Set(Object.values(INTEGRATION_FILES).flat().map(file));
  return integrationFiles().filter((path) => !named.has(path));
}

/** The flows of the console e2e file (BRAINFS_E2E_FLOW in tests/integration/cloud-sandboxes.test.ts). */
export const E2E_FLOWS = [
  "local-cli",
  "sync-fallback",
  "suspend-resume",
  "live-vercel",
  "live-modal",
  "bench",
  "bench-live",
];

/**
 * The units that run in a release run only: the W1 wall-time benchmark of blob pins, the live
 * cloud flows and the live cloud benchmark. The PR run keeps a test for each of their guards
 * (tests/unit/check-units.test.ts names them).
 */
export const RELEASE_UNITS = ["int:bench", "e2e:live-vercel", "e2e:live-modal", "e2e:bench-live"];

/** True in a release run: KIT_RELEASE_TREE=1, or a detached head. */
export function releaseRun(env = process.env, cwd = ROOT) {
  if (env.KIT_RELEASE_TREE === "1") return true;
  // `git symbolic-ref -q HEAD` exits 1 on a detached head, 0 on a branch. With no GIT_* variable
  // (a hook sets GIT_DIR), git reads the repository of cwd, never another one.
  const gitFree = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return (
    spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd, env: gitFree, stdio: "ignore" })
      .status === 1
  );
}

const RUST_GATE = ["node", "scripts/rust-gate.mjs"];

/**
 * The shared build of each group. A step with `lint` runs only with `--lint`: the kit unit lints
 * the macOS code, and `pnpm verify` lints already in `pnpm validate`.
 */
const BUILDS = {
  integration: [
    { name: "rust-check", argv: [...RUST_GATE, "check"], lint: true },
    { name: "rust-build", argv: [...RUST_GATE, "build"] },
    { name: "rust-test-binaries", argv: [...RUST_GATE, "test-binaries"] },
    { name: "rust-mac-tests", argv: [...RUST_GATE, "mac-build"] },
    { name: "test-postgres", argv: ["node", "scripts/check-units.mjs", "pg-up"] },
  ],
  e2e: [
    { name: "rust-build", argv: [...RUST_GATE, "build"] },
    { name: "rust-test-binaries", argv: [...RUST_GATE, "test-binaries"] },
    { name: "test-postgres", argv: ["node", "scripts/check-units.mjs", "pg-up"] },
  ],
};

/**
 * The units. `phase` orders the parts of a group; the lanes of one phase run at the same time.
 * `estSecs` is the measured time of the unit (scripts/kit-units.mjs gives it to the kit): the
 * Mac check run of b4fe71c, with the shared build done. The release units, which that run left
 * out, keep their estimates.
 */
export function units() {
  const release = (unit) => (RELEASE_UNITS.includes(unit.id) ? { ...unit, release: true } : unit);
  return allUnits().map(release);
}

/** The units of this run: a run that is not a release run leaves out the release units. */
export function unitsOfRun(release = releaseRun()) {
  return units().filter((unit) => release || !unit.release);
}

function allUnits() {
  const vitest = (id, group, phase, lane, estSecs, project, files, env = {}) => ({
    id,
    group,
    phase,
    lane,
    estSecs,
    project,
    files,
    env,
  });
  const named = (id) => INTEGRATION_FILES[id].map(file);
  return [
    vitest("int:pg-core", "integration", 1, "pg-core", 155, "integration", pgCoreFiles()),
    vitest("int:rls", "integration", 1, "rls", 60, "integration", named("int:rls")),
    vitest("int:model", "integration", 1, "model", 215, "integration", named("int:model")),
    vitest(
      "int:fuse-linux",
      "integration",
      1,
      "fuse",
      585,
      "integration",
      named("int:fuse-linux"),
      {
        BRAINFS_MOUNT_TRANSPORT: "fuse3",
      },
    ),
    {
      ...vitest("int:nfs-mac", "integration", 1, "nfs", 260, "integration", named("int:nfs-mac"), {
        BRAINFS_MOUNT_TRANSPORT: "nfs3",
      }),
      // The NFSv3 mount runs only on macOS: `run` on another host leaves the unit out.
      platform: "darwin",
    },
    {
      id: "int:rust",
      group: "integration",
      phase: 1,
      lane: "rust",
      estSecs: 5,
      argv: [...RUST_GATE, "mac"],
    },
    vitest("int:perf", "integration", 2, "solo", 25, "integration", named("int:perf")),
    vitest("int:bench", "integration", 2, "solo", 90, "integration", named("int:bench")),
    ...E2E_FLOWS.map((flow) =>
      vitest(
        `e2e:${flow}`,
        "e2e",
        flow.startsWith("bench") ? 2 : 1,
        // One ngrok tunnel at a time: the live flows share a lane, the two bench flows run after
        // them, one after the other.
        flow.startsWith("live-") ? "ngrok" : flow.startsWith("bench") ? "bench" : flow,
        { "local-cli": 20, "sync-fallback": 10, "suspend-resume": 10, bench: 5 }[flow] ?? 120,
        "e2e",
        [E2E_FILE],
        { BRAINFS_E2E_FLOW: flow },
      ),
    ),
  ];
}

export const GROUPS = Object.keys(BUILDS);

function groupUnits(group) {
  return unitsOfRun().filter((unit) => unit.group === group);
}

/** The command of a unit. A vitest unit writes its JUnit report to `report`. */
function unitArgv(unit, report) {
  if (!unit.project) return unit.argv;
  const errors = process.env.KIT_ERRORS_REPORTER;
  return [
    "pnpm",
    "exec",
    "vitest",
    "run",
    "--project",
    unit.project,
    ...unit.files,
    "--reporter=verbose",
    "--reporter=junit",
    ...(errors ? [`--reporter=${errors}`] : []),
    `--outputFile.junit=${report}`,
  ];
}

const escapeXml = (text) =>
  String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/**
 * A JUnit report from the output of Rust test binaries: one suite for each `Running` line, one
 * case for each `test <name> ... ok|FAILED|ignored` line.
 */
export function cargoJunit(output, unitId, exitCode) {
  const suites = [];
  let suite = null;
  for (const line of output.split("\n")) {
    const running = /^\s*Running (.+)$/.exec(line);
    if (running) {
      suite = { name: running[1].trim(), cases: [] };
      suites.push(suite);
      continue;
    }
    const result = /^test (\S+) \.\.\. (ok|FAILED|ignored)/.exec(line);
    if (!result) continue;
    if (!suite) {
      suite = { name: unitId, cases: [] };
      suites.push(suite);
    }
    suite.cases.push({ name: result[1], status: result[2] });
  }
  const failedCases = suites.flatMap((s) => s.cases).filter((c) => c.status === "FAILED").length;
  if (exitCode !== 0 && failedCases === 0) {
    // A build error or a crash fails no named test: one case carries it.
    suites.push({ name: unitId, cases: [{ name: `${unitId} exits 0`, status: "FAILED" }] });
  }
  const body = suites
    .map((s) => {
      const failures = s.cases.filter((c) => c.status === "FAILED").length;
      const skipped = s.cases.filter((c) => c.status === "ignored").length;
      const cases = s.cases
        .map((c) => {
          const inner =
            c.status === "FAILED"
              ? `<failure message="${escapeXml(c.name)} failed; the log is .kit/units/${escapeXml(unitId)}.log"/>`
              : c.status === "ignored"
                ? "<skipped/>"
                : "";
          return `    <testcase classname="${escapeXml(s.name)}" name="${escapeXml(c.name)}">${inner}</testcase>`;
        })
        .join("\n");
      return `  <testsuite name="${escapeXml(s.name)}" tests="${s.cases.length}" failures="${failures}" errors="0" skipped="${skipped}">\n${cases}\n  </testsuite>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${escapeXml(unitId)}">\n${body}\n</testsuites>\n`;
}

/** A JUnit report of the build steps: one case for each step that ran. */
function buildJunit(group, steps) {
  const failures = steps.filter((s) => s.exit !== 0).length;
  const cases = steps
    .map(
      (s) =>
        `    <testcase classname="${group}:build" name="${escapeXml(s.name)}" time="${s.secs.toFixed(1)}">${
          s.exit === 0 ? "" : `<failure message="${escapeXml(s.argv.join(" "))} exits ${s.exit}"/>`
        }</testcase>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${group}:build">\n  <testsuite name="${group}:build" tests="${steps.length}" failures="${failures}" errors="0" skipped="0">\n${cases}\n  </testsuite>\n</testsuites>\n`;
}

/**
 * The exit code in a unit's exit file: only a whole number from 0 to 255 counts (an exit status
 * of the system), an empty, cut or larger one is 1.
 */
export function exitOf(text) {
  const trimmed = text.trim();
  const code = /^\d{1,3}$/.test(trimmed) ? Number(trimmed) : 256;
  return code <= 255 ? code : 1;
}

export function unitEnv(unit, env = process.env) {
  // BRAINFS_TEST_BUILD=1 makes mount-auto-save clean and rebuild the shared target/ (a fix proof
  // in a fresh checkout). The units share one build that is done already, and the lanes run at
  // the same time, so no unit cleans it.
  const { BRAINFS_TEST_BUILD: _build, ...inherited } = env;
  return {
    ...inherited,
    // A unit runs its integration tests always: a RUN_INTEGRATION of 0 or "" in the shell of
    // the check run skips no suite, as the units of kit-units.mjs set it before.
    RUN_INTEGRATION: "1",
    ...(unit.env ?? {}),
  };
}

const reportPath = (id) => join(UNITS_DIR, `${id}.xml`);
const logPath = (id) => join(UNITS_DIR, `${id}.log`);

/** The process groups of the running units, so that a deadline or a signal stops them all. */
const running = new Set();

const lockPath = (id) => join(UNITS_DIR, `${id}.lock`);

/** The pid in a lock file, or 0 when the file is gone or holds no pid. */
function holderOf(path) {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

/** Waits a few milliseconds without a timer, as the lock is taken in sync code. */
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Takes the lock of a unit, so that two runs of one unit (a check run and a run by hand) never
 * share its report, log and errors files. Returns the pid that holds it, null when taken, or -1
 * when no attempt took it.
 *
 * Every take runs under a mutex (`<lock>.take`), held for a few file calls only, so the read of
 * a stale lock, its removal and the new link happen with no other taker in between. A file
 * appears whole: the pid goes in a file of this process first, and a hard link puts it in place,
 * which fails when a file is there. So no reader sees an empty lock. A mutex of a process that
 * died in its take, or that names a pid given out again, is removed when it is older than a
 * second; any mutex older than 10 s is removed.
 */
export function lockUnit(id) {
  const path = lockPath(id);
  const mutex = `${path}.take`;
  const mine = `${path}.${process.pid}.tmp`;
  writeFileSync(mine, `${process.pid}\n`);
  try {
    for (let attempt = 0; attempt < 400; attempt++) {
      try {
        linkSync(mine, mutex);
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        const taker = holderOf(mutex);
        const age = Date.now() - mtimeOf(mutex);
        // A take holds the mutex for a few file calls: one of a dead taker, of a pid that
        // started after the mutex (a reused pid), or with no pid, is stale after a second, and
        // any mutex after 10 s.
        if ((age > 1000 && (taker === 0 || !holds(taker, mutex))) || age > 10_000) {
          rmSync(mutex, { force: true });
        }
        pause(5);
        continue;
      }
      try {
        const holder = holderOf(path);
        if (holder === process.pid) return null;
        if (holder > 0 && holds(holder, path)) return holder;
        // No lock, or a lock of a run that ended (or a cut file): this run takes it.
        rmSync(path, { force: true });
        linkSync(mine, path);
        return null;
      } finally {
        rmSync(mutex, { force: true });
      }
    }
    return -1;
  } finally {
    rmSync(mine, { force: true });
  }
}

/**
 * True when the live process `pid` can be the one that wrote the lock at `path`: the holder
 * starts before it writes its lock. A process that got the pid of a holder that died started
 * after the lock was written, so the lock is stale (with `lstart` in whole seconds, only a pid
 * given out again in the second of the lock looks like its holder). A start time that `ps`
 * gives in a form that does not parse counts as the holder's.
 */
function holds(pid, path) {
  if (!alive(pid)) return false;
  const started = Date.parse(startOf(pid));
  return Number.isNaN(started) || started <= mtimeOf(path);
}

/** The change time of a file in milliseconds, or now when it is gone. */
function mtimeOf(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return Date.now();
  }
}

/** Frees the lock of a unit, once the run has read the unit's files. */
export function unlockUnit(id) {
  rmSync(lockPath(id), { force: true });
}

let works = 0;

/**
 * A new work folder of one unit run, `.kit/units/work/<pid>-<n>-<time>`. The unit writes its
 * report, log and errors there, never in the shared files: a process left from another run (a
 * supervisor that got SIGKILL leaves its unit's group alive) writes only into the folder of its
 * own run. The folders of processes that ended are removed.
 */
function workDir() {
  const base = join(UNITS_DIR, "work");
  mkdirSync(base, { recursive: true });
  for (const name of readdirSync(base)) {
    const pid = Number(name.split("-")[0]);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !alive(pid)) {
      // A process left from that run can still write into the folder while it goes: the
      // removal then fails, and a later run removes it. It never stops this run.
      try {
        rmSync(join(base, name), { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // removed by a later run
      }
    }
  }
  const dir = join(base, `${process.pid}-${++works}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Puts a unit's file from its work folder in the shared path whole, or removes the shared one. */
function publish(from, to) {
  if (!existsSync(from)) {
    rmSync(to, { force: true });
    return;
  }
  const tmp = `${to}.${process.pid}.${++writes}.tmp`;
  copyFileSync(from, tmp);
  renameSync(tmp, to);
}

/**
 * Runs one unit with its output in its log. Resolves to its exit code. The unit's lock stays
 * held: the caller reads the unit's files, then frees it with unlockUnit. The unit writes into a
 * work folder of this run; when its whole process group is gone, its files go to the shared
 * paths of `.kit/units`, each one whole.
 */
function runUnit(unit, extraEnv = {}) {
  mkdirSync(UNITS_DIR, { recursive: true });
  const holder = lockUnit(unit.id);
  if (holder !== null) {
    // Its files belong to the other run: this run leaves them as they are.
    process.stdout.write(
      `[check-units] ${unit.id} did not start: another run (pid ${holder}) runs it\n`,
    );
    return Promise.resolve({ exit: 1, secs: 0, locked: true });
  }
  const work = workDir();
  const report = join(work, `${unit.id}.xml`);
  const errors = join(work, `${unit.id}.errors`);
  const logFile = join(work, `${unit.id}.log`);
  const argv = unitArgv(unit, report);
  const log = openSync(logFile, "w");
  writeFileSync(log, `$ ${argv.join(" ")}\n`);
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: ROOT,
      env: { ...unitEnv(unit), ...extraEnv, KIT_UNIT_ERRORS: errors },
      stdio: ["ignore", log, log],
      detached: true,
    });
    running.add(child.pid);
    let finished = false;
    const finish = async (code) => {
      // An `error` event can come before `exit`: the first one counts.
      if (finished) return;
      finished = true;
      // What is left of the unit's process group would still write the unit's files after its
      // lock is freed: it gets SIGKILL, and the unit ends when its group is gone.
      if (child.pid) await endGroup(child.pid);
      running.delete(child.pid);
      // A unit that the deadline or a signal stopped did not finish its tests: it fails, even
      // when it handled SIGTERM and exited 0.
      const exit = stopped && (code ?? 1) === 0 ? 143 : (code ?? 1);
      if (stopped) writeFileSync(log, "[check-units] the run stopped (deadline or signal)\n");
      if (!unit.project) {
        const output = readFileSync(logFile, "utf8");
        writeFileSync(report, cargoJunit(output, unit.id, exit));
      }
      closeSync(log);
      publish(report, reportPath(unit.id));
      publish(errors, errorsPath(unit.id));
      publish(logFile, logPath(unit.id));
      rmSync(work, { recursive: true, force: true });
      const secs = (Date.now() - started) / 1000;
      process.stdout.write(`[check-units] ${unit.id} exits ${exit} after ${secs.toFixed(0)} s\n`);
      done({ exit, secs });
    };
    child.on("error", () => finish(127));
    child.on("exit", (code, signal) => finish(signal ? 128 : code));
  });
}

/**
 * Kills what is left of a process group whose leader exited, and waits until the group is gone
 * (5 s at most: SIGKILL cannot be ignored, so only an uninterruptible wait in the kernel lasts).
 */
async function endGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // the group already ended
    return;
  }
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    try {
      process.kill(-pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** True after a deadline or a signal: no unit starts after it. */
let stopped = false;

/** The stop that stopAll started: the deadline and a signal wait on the same one. */
let stopping = null;

/**
 * Stops every running unit: SIGTERM to each process group, then SIGKILL to each group still
 * alive after graceMs. It keeps the groups of the units that ran at the stop, also after their
 * leader exits: a descendant that ignores SIGTERM still gets SIGKILL. The returned promise is
 * settled when no group is alive or SIGKILL went out; a caller that exits waits on it.
 */
export function stopAll(graceMs = 10_000) {
  stopped = true;
  if (stopping) return stopping;
  const groups = [...running];
  const live = (sig) =>
    groups.filter((pid) => {
      try {
        process.kill(-pid, sig);
        return true;
      } catch {
        // the group already ended
        return false;
      }
    });
  live("SIGTERM");
  const at = Date.now();
  stopping = new Promise((done) => {
    const poll = setInterval(() => {
      if (live(0).length === 0) {
        clearInterval(poll);
        done();
      } else if (Date.now() - at >= graceMs) {
        live("SIGKILL");
        clearInterval(poll);
        done();
      }
    }, 50);
  });
  return stopping;
}

/** Waits for the stop that a deadline or a signal started, if one did. */
export async function stopDone() {
  if (stopping) await stopping;
}

let writes = 0;

/** Writes a file whole: a reader sees no file or the full text, never a part. */
export function writeWhole(path, text) {
  // A temp file of this writer alone: two writers at once never rename each other's file.
  const tmp = `${path}.${process.pid}.${++writes}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/**
 * Runs the build steps of a group in the foreground. Returns true when all of them pass. Its
 * report goes to `dir` too (a shard run's folder), so that the kit's copy comes from this run.
 */
export function runBuild(group, { lint, dir, plan = BUILDS[group] }) {
  const steps = [];
  let ok = true;
  for (const step of plan) {
    if (step.lint && !lint) continue;
    process.stdout.write(`[check-units] ${group}:build ${step.name}: ${step.argv.join(" ")}\n`);
    const started = Date.now();
    const r = spawnSync(step.argv[0], step.argv.slice(1), { cwd: ROOT, stdio: "inherit" });
    const exit = r.status ?? 1;
    steps.push({ ...step, exit, secs: (Date.now() - started) / 1000 });
    if (exit !== 0) {
      ok = false;
      break;
    }
  }
  mkdirSync(UNITS_DIR, { recursive: true });
  const report = buildJunit(group, steps);
  writeWhole(reportPath(`${group}:build`), report);
  if (dir) writeWhole(join(dir, `${group}:build.xml`), report);
  return ok;
}

/**
 * Runs the units, phase by phase; the lanes of a phase at the same time. `onDone` gets each
 * unit's result as it ends.
 */
export async function runLanes(list, onDone = () => {}) {
  const phases = [...new Set(list.map((u) => u.phase))].sort((a, b) => a - b);
  const results = new Map();
  for (const phase of phases) {
    const lanes = new Map();
    for (const unit of list.filter((u) => u.phase === phase)) {
      lanes.set(unit.lane, [...(lanes.get(unit.lane) ?? []), unit]);
    }
    await Promise.all(
      [...lanes.values()].map(async (lane) => {
        for (const unit of lane) {
          if (stopped) {
            const note = `[check-units] ${unit.id} did not start: the run stopped (deadline or signal)\n`;
            mkdirSync(UNITS_DIR, { recursive: true });
            process.stdout.write(note);
            // Its log says why, unless another run holds the unit and its files.
            const locked = lockUnit(unit.id) !== null;
            if (!locked) {
              // Its files say this run: no report or errors of an earlier run stay behind.
              writeFileSync(logPath(unit.id), note);
              rmSync(errorsPath(unit.id), { force: true });
              writeWhole(reportPath(unit.id), cargoJunit(note, unit.id, 1));
            }
            const result = { exit: 1, secs: 0, ...(locked ? { locked } : {}) };
            results.set(unit.id, result);
            try {
              await onDone(unit, result);
            } finally {
              if (!locked) unlockUnit(unit.id);
            }
            continue;
          }
          const result = await runUnit(unit);
          results.set(unit.id, result);
          try {
            // The lock holds while onDone reads the unit's files: no other run writes them.
            await onDone(unit, result);
          } finally {
            if (!result.locked) unlockUnit(unit.id);
          }
        }
      }),
    );
  }
  return results;
}

/** Where a unit run by the supervisor writes the errors outside its tests (KIT_UNIT_ERRORS). */
const errorsPath = (id) => join(UNITS_DIR, `${id}.errors`);

function tail(path, lines) {
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf8").split("\n").slice(-lines).join("\n");
}

function pickUnits(group, ids) {
  const list = ids.length === 0 ? groupUnits(group) : units().filter((u) => u.group === group);
  if (ids.length === 0) {
    for (const unit of units().filter(
      (u) => u.group === group && u.release && !list.some((v) => v.id === u.id),
    )) {
      process.stdout.write(
        `[check-units] ${unit.id} runs in a release run only (KIT_RELEASE_TREE=1 or a detached head): it does not run here\n`,
      );
    }
    for (const unit of list.filter((u) => u.platform && u.platform !== process.platform)) {
      process.stdout.write(
        `[check-units] ${unit.id} needs ${unit.platform}: it does not run here\n`,
      );
    }
    return list.filter((u) => !u.platform || u.platform === process.platform);
  }
  const unknown = ids.filter((id) => !list.some((u) => u.id === id));
  if (unknown.length > 0) throw new Error(`${unknown.join(", ")}: no unit of ${group}`);
  return list.filter((u) => ids.includes(u.id));
}

async function commandRun(group, ids) {
  process.on("SIGINT", () => stopAll().then(() => process.exit(130)));
  process.on("SIGTERM", () => stopAll().then(() => process.exit(143)));
  return runByHand(group, pickUnits(group, ids));
}

/**
 * A run by hand (`run <group>`, as pnpm verify starts it): the build, then the units. Its reports,
 * logs and errors files go to a folder of this run too (`dir`), while each unit's lock holds, so
 * a later run that rewrites the shared files of `.kit/units` leaves this run's record whole.
 */
export async function runByHand(group, list, { dir = handRunDir(), plan } = {}) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (!runBuild(group, { lint: false, dir, ...(plan ? { plan } : {}) })) {
    process.stdout.write(`[check-units] ${group}:build failed: no unit ran\n`);
    return 1;
  }
  // Each unit's log, whole, when the unit ends: the output of the run is the output of its units.
  const results = await runLanes(list, (unit, result) => {
    // A unit that another run holds has its log in that run.
    if (result.locked) return;
    snapshotUnit(unit.id, dir);
    const log = join(dir, `${unit.id}.log`);
    process.stdout.write(`\n[check-units] ===== ${unit.id}: ${log} =====\n`);
    if (existsSync(log)) process.stdout.write(readFileSync(log, "utf8"));
  });
  await stopDone();
  const failed = list.filter((u) => results.get(u.id)?.exit !== 0);
  process.stdout.write("\n[check-units] unit            exit  secs\n");
  for (const unit of list) {
    const r = results.get(unit.id);
    process.stdout.write(
      `[check-units] ${unit.id.padEnd(16)}${String(r?.exit ?? "-").padEnd(6)}${(r?.secs ?? 0).toFixed(0)}\n`,
    );
  }
  if (failed.length > 0) {
    process.stdout.write(`[check-units] failed: ${failed.map((u) => u.id).join(", ")}\n`);
  }
  process.stdout.write(`[check-units] the reports of this run: ${dir}\n`);
  return failed.length === 0 ? 0 : 1;
}

/** The folder of one run by hand; the newest runs by hand keep theirs, older ones are removed. */
function handRunDir() {
  const base = join(UNITS_DIR, "run");
  mkdirSync(base, { recursive: true });
  const old = readdirSync(base)
    .filter((name) => /^hand-\d+$/.test(name))
    .filter((name) => !alive(Number(name.slice("hand-".length))))
    .map((name) => ({ name, at: mtimeOf(join(base, name)) }))
    .sort((x, y) => y.at - x.at);
  for (const { name } of old.slice(5)) rmSync(join(base, name), { recursive: true, force: true });
  return join(base, `hand-${process.pid}`);
}

/**
 * The folder of a shard run. A run by hand (no KIT_SHARD_RUN) gets a folder of its own process,
 * so two runs by hand never remove or copy each other's files. The folder name is a lowercase
 * hash of the run id: two ids never share a folder, also on a disk that ignores case ("A" and
 * "a"), and no id names `.kit/units/run` or a folder above it. An empty id is refused.
 */
export function runDir() {
  const shard = process.env.KIT_SHARD_RUN;
  if (shard === "") throw new Error("KIT_SHARD_RUN is empty: name the shard run");
  // A shard run and a run by hand name their folders apart: a shard id "local-1234" never takes
  // the folder of the run by hand of pid 1234.
  const [kind, id] = shard === undefined ? ["local", String(process.pid)] : ["shard", shard];
  // A readable part for a person, and the hash that keeps the name one to one.
  const label = id
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "_")
    .slice(0, 40);
  const hash = createHash("sha256").update(`${kind}\0${id}`).digest("hex").slice(0, 16);
  return join(UNITS_DIR, "run", `${kind}-${label}-${hash}`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function supervisorPid(dir) {
  const path = join(dir, "serve.pid");
  if (!existsSync(path)) return null;
  const pid = Number(readFileSync(path, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** The start time of a live process as `ps` gives it (`lstart`), or "" when it is gone. */
export function startOf(pid) {
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  return ps.status === 0 ? (ps.stdout ?? "").trim() : "";
}

/** What a start keeps of a file of its run folder, or "" when the file is gone. */
const keptIn = (dir, name) => {
  const path = join(dir, name);
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
};

/**
 * True when pid is the live supervisor that the start of the shard run in `dir` spawned. A pid
 * in an old serve.pid can name another process after the system gives it out again, also in the
 * same second and with a like command line. So the start gives its supervisor a random token
 * (serve.token) on its command line, and keeps its start time (serve.started): the process
 * must have that start time, and its command line must end with `check-units.mjs serve ...`,
 * the token and this run folder. No other process carries a token of 128 random bits.
 */
export function isSupervisor(pid, dir) {
  if (!alive(pid)) return false;
  const token = keptIn(dir, "serve.token");
  const started = keptIn(dir, "serve.started");
  if (!/^[0-9a-f]{32}$/.test(token) || started === "" || startOf(pid) !== started) return false;
  const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  const line = (ps.stdout ?? "").trim();
  return (
    ps.status === 0 && /check-units\.mjs serve /.test(line) && line.endsWith(` ${token} ${dir}`)
  );
}

/**
 * True while the supervisor that the start of `dir` spawned still runs: it wrote no serve.done,
 * and the live process with its pid is that supervisor (isSupervisor). A pid alone proves
 * nothing: the system can give it to another process after the supervisor ends.
 */
export function serving(dir) {
  const pid = supervisorPid(dir);
  return Boolean(pid && !existsSync(join(dir, "serve.done")) && isSupervisor(pid, dir));
}

/**
 * Waits for the exit file of unit `id` in the shard run folder `dir`. True when the file is
 * there; false when the supervisor ended (or is not this run's) with no result for the unit.
 */
export async function servedResult(dir, id, pollMs = 1000) {
  const exitFile = join(dir, `${id}.exit`);
  for (;;) {
    if (existsSync(exitFile)) return true;
    if (!serving(dir)) return existsSync(exitFile);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * Stops the old supervisor `pid`: SIGTERM to its process group, then SIGKILL after `graceMs`,
 * and waits until the group is gone. A start removes the run folder only after this: an old
 * supervisor never writes a result into the folder of the new run.
 */
async function stopSupervisor(pid, graceMs) {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // the old supervisor already ended
    return;
  }
  const until = Date.now() + graceMs;
  while (Date.now() < until) {
    try {
      process.kill(-pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  await endGroup(pid);
}

/**
 * `start <group>`: stops the old supervisor of this shard run, runs the build, and spawns the
 * supervisor. `plan` replaces the build steps (a test runs none). `graceMs` is the time the old
 * supervisor gets to stop its units (its own stop gives them 10 s) before it gets SIGKILL.
 */
export async function commandStart(group, options) {
  const dir = runDir();
  // One start of a shard run at a time: two starts with one id never build in one folder at
  // once, and a later start sees the supervisor of the earlier one (serve.pid) and stops it.
  return withStartLock(dir, () => startLocked(group, dir, options));
}

/**
 * The longest wait for a start lock: a start holds it for the stop of the old supervisor and
 * the build (at most some minutes). A wait past it ends with an error that names the holder,
 * so a lock that looks held (a pid given out again in the second of the lock) never hangs a run.
 */
export const START_LOCK_WAIT_MS = 45 * 60_000;

/** Takes the start lock `lock`, retried every 200 ms; throws when `waitMs` passes first. */
export async function takeStartLock(lock, waitMs = START_LOCK_WAIT_MS) {
  const until = Date.now() + waitMs;
  for (;;) {
    const holder = lockUnit(lock);
    if (holder === null) return;
    if (Date.now() >= until) {
      throw new Error(`the start lock ${lock} is still held by ${holder} after ${waitMs} ms`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Runs `fn` under the start lock of the shard run folder `dir`. A start holds it while it stops
 * the old supervisor, replaces the folder and gives the new supervisor its token; a supervisor
 * holds it while it checks its token and puts a result in the folder; a unit holds it while it
 * reads its result. So none of these sees the folder of one run half replaced by another.
 */
export async function withStartLock(dir, fn, waitMs = START_LOCK_WAIT_MS) {
  const lock = `start-${basename(dir)}`;
  await takeStartLock(lock, waitMs);
  try {
    return await fn();
  } finally {
    unlockUnit(lock);
  }
}

/**
 * Puts the result of a unit in the shard run folder `dir`, under the start lock, when `token`
 * is still the folder's: false when a later start took the folder, which then gets nothing.
 */
export function publishResult(dir, token, unit, result) {
  return withStartLock(dir, () => {
    if (keptIn(dir, "serve.token") !== token) return false;
    if (!result.locked) snapshotUnit(unit.id, dir);
    writeWhole(join(dir, `${unit.id}.exit`), `${result.exit}\n`);
    return true;
  });
}

async function startLocked(group, dir, { lint, plan, graceMs = 15_000 }) {
  const old = supervisorPid(dir);
  // A supervisor that wrote serve.done ended: its pid can belong to another process now.
  if (old && !existsSync(join(dir, "serve.done")) && isSupervisor(old, dir)) {
    await stopSupervisor(old, graceMs);
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const ok = runBuild(group, { lint, dir, ...(plan ? { plan } : {}) });
  copyReport(`${group}:build`, dir);
  if (!process.env.KIT_SHARD_RUN) {
    // A run by hand starts no supervisor: each unit then builds and runs alone.
    rmSync(dir, { recursive: true, force: true });
    return ok ? 0 : 1;
  }
  if (!ok) {
    writeFileSync(join(dir, "build-failed"), `${group}\n`);
    return 1;
  }
  // The units' budgets add up to the deadline of the supervisor; at it, it stops what still runs.
  const deadlineMs = groupUnits(group).reduce((sum, u) => sum + u.estSecs, 0) * 3 * 1000;
  const log = openSync(join(dir, "serve.log"), "w");
  const token = randomBytes(16).toString("hex");
  writeFileSync(join(dir, "serve.token"), `${token}\n`);
  const child = spawn(
    process.execPath,
    // The token and the run folder last: a later start knows its own supervisor by them.
    [join(ROOT, "scripts/check-units.mjs"), "serve", group, String(deadlineMs), token, dir],
    { cwd: ROOT, env: process.env, stdio: ["ignore", log, log], detached: true },
  );
  writeFileSync(join(dir, "serve.pid"), `${child.pid}\n`);
  // The start time tells this supervisor from a later process that gets its pid.
  writeFileSync(join(dir, "serve.started"), `${startOf(child.pid)}\n`);
  child.unref();
  process.stdout.write(`[check-units] ${group}: the supervisor ${child.pid} runs the units\n`);
  return 0;
}

async function commandServe(group, deadlineMs, token) {
  const dir = runDir();
  // A later start of this shard run gives its supervisor a new token: a result of this one then
  // goes into no folder of that run.
  const owns = () => keptIn(dir, "serve.token") === token;
  const timer = setTimeout(() => {
    process.stdout.write(`[check-units] the deadline of ${deadlineMs} ms: the units stop\n`);
    stopAll();
  }, deadlineMs);
  timer.unref();
  process.on("SIGTERM", () => stopAll().then(() => process.exit(143)));
  await runLanes(groupUnits(group), async (unit, result) => {
    // A later start took the folder (also one that could not stop this supervisor): this one
    // stops its units, and its results go nowhere.
    if (!(await publishResult(dir, token, unit, result))) stopAll();
  });
  // The groups of the stopped units are gone (or got SIGKILL) before the run says it is done.
  await stopDone();
  await withStartLock(dir, () => {
    if (owns()) writeWhole(join(dir, "serve.done"), "done\n");
  });
  return 0;
}

/**
 * Copies a unit's report, log and errors file into the folder of its shard run, while its lock
 * holds: the kit's consumer reads this copy, never the shared files that a later run rewrites.
 */
export function snapshotUnit(id, dir) {
  mkdirSync(dir, { recursive: true });
  for (const [from, name] of [
    [reportPath(id), `${id}.xml`],
    [logPath(id), `${id}.log`],
    [errorsPath(id), `${id}.errors`],
  ]) {
    rmSync(join(dir, name), { force: true });
    if (existsSync(from)) copyFileSync(from, join(dir, name));
  }
}

/**
 * Copies a unit's report and errors file to the paths the kit gave the unit, from `dir` (a shard
 * run's snapshot) or from the shared unit files.
 */
export function copyReport(id, dir = UNITS_DIR, env = process.env) {
  const report = join(dir, `${id}.xml`);
  const target = env.KIT_UNIT_REPORT;
  if (target && existsSync(report) && resolve(target) !== report) copyFileSync(report, target);
  const errorsFile = join(dir, `${id}.errors`);
  const errors = env.KIT_UNIT_ERRORS;
  if (errors && existsSync(errorsFile) && resolve(errors) !== errorsFile) {
    copyFileSync(errorsFile, errors);
  }
}

async function commandUnit(id) {
  const unit = units().find((u) => u.id === id);
  if (!unit) throw new Error(`${id}: no such unit`);
  const dir = runDir();
  if (existsSync(join(dir, "build-failed"))) {
    process.stdout.write(`[check-units] ${id}: the shared build ${unit.group}:build failed\n`);
    return 1;
  }
  const exit = await takeResult(dir, id);
  if (exit !== null) return exit;
  // No supervisor, or one that ended with no result: the unit builds and runs alone.
  return runAlone(unit);
}

/**
 * Waits for the supervisor's result of unit `id` in the shard run folder `dir`, and takes it:
 * prints its log, copies its report for the kit and removes its exit file. Null when there is
 * no supervisor or it ended with no result. It reads the result under the start lock of the
 * folder: a restart never replaces the folder while the result is read, and a result that a
 * restart removed before the lock is waited for again, in the new run.
 */
export async function takeResult(dir, id, waitMs = START_LOCK_WAIT_MS) {
  const exitFile = join(dir, `${id}.exit`);
  const lock = `start-${basename(dir)}`;
  for (;;) {
    const pid = supervisorPid(dir);
    if (!pid || !(await servedResult(dir, id))) {
      if (pid) {
        process.stdout.write(`[check-units] ${id}: the supervisor ${pid} ended with no result\n`);
        process.stdout.write(`${tail(join(dir, "serve.log"), 60)}\n`);
      }
      return null;
    }
    await takeStartLock(lock, waitMs);
    try {
      // A restart replaced the folder before the lock: wait for the result of the new run.
      if (!existsSync(exitFile)) continue;
      const exit = exitOf(readFileSync(exitFile, "utf8"));
      // The snapshot of this shard run, never the shared files a later run may have rewritten.
      const log = join(dir, `${id}.log`);
      if (existsSync(log)) process.stdout.write(readFileSync(log, "utf8"));
      copyReport(id, dir);
      // A retry of the unit with the same run id runs it again.
      rmSync(exitFile, { force: true });
      return exit;
    } finally {
      unlockUnit(lock);
    }
  }
}

/**
 * Builds and runs one unit alone, with no supervisor. Its files go to a folder of this run too
 * (`dir`), while the unit's lock holds, and the kit's copy comes from that folder: a later run
 * that rewrites the shared files of `.kit/units` leaves this run's record whole.
 */
export async function runAlone(unit, { dir = handRunDir(), plan } = {}) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (!runBuild(unit.group, { lint: false, dir, ...(plan ? { plan } : {}) })) return 1;
  const result = await runUnit(unit);
  // The report and the log of a unit that another run holds are not the results of this run.
  if (result.locked) return 1;
  try {
    snapshotUnit(unit.id, dir);
  } finally {
    unlockUnit(unit.id);
  }
  const log = join(dir, `${unit.id}.log`);
  if (existsSync(log)) process.stdout.write(readFileSync(log, "utf8"));
  copyReport(unit.id, dir);
  return result.exit;
}

/** Starts the shared test Postgres and builds its template once, before the lanes start. */
async function commandPgUp() {
  const setup = await import(
    pathToFileURL(join(ROOT, "tests/integration/helpers/global-setup-postgres.ts")).href
  );
  const shared = await setup.setupSharedPostgres();
  process.stdout.write(`[check-units] test Postgres ready, template ${shared.template}\n`);
  return 0;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const flags = rest.filter((a) => a.startsWith("--"));
  const args = rest.filter((a) => !a.startsWith("--"));
  const needGroup = () => {
    if (!GROUPS.includes(args[0])) throw new Error(`name a group: ${GROUPS.join(", ")}`);
    return args[0];
  };
  if (command === "run") return commandRun(needGroup(), args.slice(1));
  if (command === "start") return commandStart(needGroup(), { lint: flags.includes("--lint") });
  if (command === "serve") return commandServe(needGroup(), Number(args[1]), args[2]);
  if (command === "unit") return commandUnit(args[0]);
  if (command === "pg-up") return commandPgUp();
  if (command === "list") {
    process.stdout.write(`${JSON.stringify({ builds: BUILDS, units: units() }, null, 2)}\n`);
    return 0;
  }
  throw new Error("usage: check-units.mjs run|start|unit|list <group|id>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`[check-units] ${err.message}\n`);
      process.exit(2);
    },
  );
}
