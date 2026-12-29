// The test units of the check run (scripts/check-units.mjs, scripts/kit-units.mjs): each test runs
// once, in one unit, and no test file or Rust test is left out of every unit.
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cargoJunit,
  E2E_FILE,
  E2E_FLOWS,
  exitOf,
  integrationFiles,
  RELEASE_UNITS,
  releaseRun,
  SKIPPED_DIRS,
  unitEnv,
  units,
  unitsOfRun,
} from "../../scripts/check-units.mjs";

const ROOT = process.cwd();

interface Unit {
  id: string;
  group: string;
  phase: number;
  lane: string;
  estSecs: number;
  project?: string;
  files?: string[];
  env?: Record<string, string>;
  argv?: string[];
  release?: boolean;
}

const ALL = units() as Unit[];
const ofGroup = (group: string) => ALL.filter((u) => u.group === group);

/** Every .rs file under a folder, skipping build output, packages, git and scratch folders. */
function rustFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (["target", "node_modules", ".git", ".context", ".kit"].includes(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...rustFiles(path));
    else if (name.endsWith(".rs")) out.push(path);
  }
  return out;
}

/** The folders that the integration project of vitest.config.ts excludes at any depth. */
function vitestSkippedDirs(): string[] {
  const config = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");
  const project = config.slice(config.indexOf('name: "integration"'));
  const from = project.indexOf("exclude:");
  const exclude = project.slice(from, project.indexOf("]", from));
  return [...exclude.matchAll(/"\*\*\/([^/"*]+)\/\*\*"/g)].map((m) => m[1] as string).sort();
}

/** Every integration test file, found by a walk of its own, apart from integrationFiles(). */
function walkTests(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    if (vitestSkippedDirs().includes(name)) continue;
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) out.push(...walkTests(rel));
    else if (name.endsWith(".test.ts")) out.push(rel);
  }
  return out.sort();
}

/**
 * The describes of more than one flow in the console e2e file, and what is wrong with them: each
 * child test gates on one flow, and that flow is one of the parent's, else it never runs or runs
 * twice.
 */
function sharedDescribes(src: string): { shared: number; problems: string[] } {
  const lines = src.split("\n");
  const starts = lines.flatMap((line, i) => (/^ {2}(describe|it|test)\b/.test(line) ? [i] : []));
  const shared = starts.filter((i) => lines[i]?.includes(" || "));
  const problems: string[] = [];
  const flowsOf = (line: string) => [...line.matchAll(/inFlow\("([a-z-]+)"\)/g)].map((m) => m[1]);
  // Under any flow-gated describe, one flow or many, a gated test or describe at any depth gates
  // on flows of EVERY gated describe around it: a flow outside one of them never runs there. The
  // describes around a line are found by indentation.
  // The condition of a gate, from `runIf(` to its closing parenthesis, on as many lines as it
  // takes.
  const conditionAt = (i: number): string => {
    const text = lines.slice(i).join("\n");
    const open = text.indexOf("runIf(") + "runIf(".length;
    let depth = 1;
    for (let j = open; j < text.length; j++) {
      if (text[j] === "(") depth++;
      if (text[j] === ")" && --depth === 0) return text.slice(open, j);
    }
    return text.slice(open);
  };
  const around: { indent: number; flows: string[] }[] = [];
  for (const [i, line] of lines.entries()) {
    const node = line.match(/^(\s*)(describe|it|test)\b/);
    if (!node) continue;
    const indent = node[1]?.length ?? 0;
    while (around.length > 0 && (around.at(-1)?.indent ?? 0) >= indent) around.pop();
    const gated = /^\s*(describe|it|test)\.runIf\(/.test(line);
    const flows = gated ? flowsOf(conditionAt(i)) : [];
    // A gate that names no flow runs in no flow of the console e2e unit, or in all of them.
    if (gated && flows.length === 0) problems.push(`gated on no flow: ${line.trim()}`);
    for (const flow of flows) {
      if (around.some((d) => d.flows.length > 0 && !d.flows.includes(flow))) {
        problems.push(`flow ${flow} is not a flow of its describe: ${line.trim()}`);
      }
    }
    // Under a describe of more than one flow, a test at any depth runs in one flow only: its
    // own gate or a describe between names one flow, else it runs once for each flow.
    const test = node[2] !== "describe";
    const multi = around.some((d) => d.flows.length > 1);
    const one = flows.length === 1 || around.some((d) => d.flows.length === 1);
    if (test && multi && !one) problems.push(`not gated on one flow: ${line.trim()}`);
    around.push({ indent, flows });
  }
  for (const start of shared) {
    const end = starts.find((i) => i > start) ?? lines.length;
    const tests = lines.slice(start, end).filter((line) => /^ {6}(it|test)\b/.test(line));
    if (tests.length < 2) problems.push(`one test only: ${lines[start]}`);
  }
  return { shared: shared.length, problems };
}

/** The lines that name `property_tests` but the module line of an owned property test module. */
function propertyTestsOutside(files: Record<string, string>): string[] {
  return Object.entries(files).flatMap(([path, src]) =>
    src
      .split("\n")
      .filter((line) => line.includes("property_tests"))
      .filter((line) => !/^\s*mod property_tests \{\s*$/.test(line))
      .map((line) => `${path}: ${line.trim()}`),
  );
}

/**
 * The places of the Rust name `name`: every identifier token of every file equal to it, in code
 * or in a comment. An owned test is skipped by its full name in every test binary, so its name
 * is declared once in the repository.
 */
function placesOf(files: Record<string, string>, name: string): string[] {
  return Object.entries(files).flatMap(([path, src]) =>
    [...src.matchAll(/[A-Za-z0-9_]+/g)]
      .map((m) => m[0])
      .filter((token) => token === name)
      .map((token) => `${path}: ${token}`),
  );
}

/** The owned-test module of the Rust gate, loaded in the tests that read it. */
const rustOwned = () => import("../../scripts/rust-owned-tests.mjs");

/** An env with no GIT_* variable, so a git call in a temp repo never reaches this checkout. */
function cleanGitEnv(): NodeJS.ProcessEnv {
  // KIT_RELEASE_TREE=1 (a release check run) makes every tree a release tree: the test sets it.
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && k !== "KIT_RELEASE_TREE"),
  );
}

describe("the check run units", () => {
  it("each integration test file runs in exactly one unit, mount-auto-save once for each transport", () => {
    const runs = new Map<string, string[]>();
    for (const unit of ofGroup("integration").filter((u) => u.project)) {
      expect(unit.project, unit.id).toBe("integration");
      for (const file of unit.files ?? []) {
        runs.set(file, [...(runs.get(file) ?? []), unit.id]);
      }
    }
    // The folders the runner skips are the folders vitest skips.
    expect([...SKIPPED_DIRS].sort()).toEqual(vitestSkippedDirs());
    expect(vitestSkippedDirs()).toEqual(["node_modules", "target"]);
    const files = integrationFiles();
    // The console e2e file runs in the e2e project only (vitest.config.ts excludes it here).
    expect(files).toEqual(walkTests("tests/integration").filter((f) => f !== E2E_FILE));
    expect(files.length).toBeGreaterThan(20);
    expect([...runs.keys()].sort()).toEqual(files);
    for (const [file, ids] of runs) {
      if (file.endsWith("/mount-auto-save.test.ts")) {
        expect(ids.sort(), file).toEqual(["int:fuse-linux", "int:nfs-mac"]);
      } else {
        expect(ids, file).toHaveLength(1);
      }
    }
    const transport = (id: string) => ALL.find((u) => u.id === id)?.env?.BRAINFS_MOUNT_TRANSPORT;
    expect(transport("int:fuse-linux")).toBe("fuse3");
    expect(transport("int:nfs-mac")).toBe("nfs3");
    expect(runs.has(E2E_FILE)).toBe(false);
  });

  it("the mount-auto-save file runs the transport its unit names", () => {
    const src = readFileSync(join(ROOT, "tests/integration/mount-auto-save.test.ts"), "utf8");
    expect(src).toContain('if (TRANSPORT !== "nfs3") {');
    expect(src).toContain('if (process.platform === "darwin" && TRANSPORT !== "fuse3") {');
  });

  it("the console e2e file runs in the e2e project only, one unit for each flow", () => {
    const e2e = ofGroup("e2e");
    expect(e2e.map((u) => u.env?.BRAINFS_E2E_FLOW)).toEqual(E2E_FLOWS);
    for (const unit of e2e) {
      expect(unit.project, unit.id).toBe("e2e");
      expect(unit.files, unit.id).toEqual([E2E_FILE]);
      expect(unit.id).toBe(`e2e:${unit.env?.BRAINFS_E2E_FLOW}`);
    }
    // The flows of the test file are the flows of the units.
    const src = readFileSync(join(ROOT, E2E_FILE), "utf8");
    const declared = /const E2E_FLOWS = \[([^\]]*)\]/.exec(src)?.[1] ?? "";
    expect([...declared.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(E2E_FLOWS);
  });

  it("every test of the console e2e file belongs to a flow", () => {
    const src = readFileSync(join(ROOT, E2E_FILE), "utf8");
    // The file has one top-level describe; each of its children is a test or a describe.
    expect(src.match(/^(describe|it|test)[.(]/gm)).toHaveLength(1);
    const children = src.match(/^ {2}(describe|it|test)\b[^\n]*/gm) ?? [];
    expect(children.length).toBeGreaterThan(8);
    for (const line of children) {
      expect(line, line).toMatch(
        /^ {2}(describe|it)\.runIf\(inFlow\("[a-z-]+"\)( \|\| inFlow\("[a-z-]+"\))*\)\(/,
      );
    }
    for (const m of src.matchAll(/inFlow\("([a-z-]+)"\)/g)) {
      expect(E2E_FLOWS, m[1]).toContain(m[1]);
    }
    for (const flow of E2E_FLOWS) {
      expect(src, flow).toMatch(new RegExp(`(it|describe)\\.runIf\\([^\\n]*inFlow\\("${flow}"\\)`));
    }
    const { shared, problems } = sharedDescribes(src);
    expect(shared).toBeGreaterThan(1);
    expect(problems).toEqual([]);
  });

  it("the bench and the live cloud units run in a release run only", () => {
    expect(ALL.filter((u) => u.release).map((u) => u.id)).toEqual(RELEASE_UNITS);
    expect(RELEASE_UNITS).toEqual([
      "int:bench",
      "e2e:live-vercel",
      "e2e:live-modal",
      "e2e:bench-live",
    ]);
    expect(unitsOfRun(true)).toEqual(ALL);
    expect(unitsOfRun(false).map((u: Unit) => u.id)).toEqual(
      ALL.filter((u) => !RELEASE_UNITS.includes(u.id)).map((u) => u.id),
    );
    expect(ALL.find((u) => u.id === "int:bench")?.files).toEqual([
      "tests/integration/blob-pins-bench.test.ts",
    ]);
    // The live part of the bench leaves the PR run; its dry-run part stays (e2e:bench).
    const src = readFileSync(join(ROOT, E2E_FILE), "utf8");
    expect(src).toMatch(/it\.runIf\(inFlow\("bench-live"\)\)\(\s*"BFS-14 AC3\.2:/);
    expect(src).toMatch(/it\.runIf\(inFlow\("bench"\)\)\(\s*"BFS-14 AC3\.1:/);
  });

  it("a release run is KIT_RELEASE_TREE=1 or a detached head", () => {
    const dir = mkdtempSync(join(tmpdir(), "check-units-release-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
          cwd: dir,
          env: cleanGitEnv(),
          stdio: "ignore",
        });
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "one");
      // A GIT_DIR of another repository (as a git hook sets it) changes neither that repository
      // nor the answer for this one.
      const other = join(dir, "other");
      execFileSync("git", ["init", "-q", "-b", "main", other], {
        env: cleanGitEnv(),
        stdio: "ignore",
      });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "o",
        ],
        { cwd: other, env: cleanGitEnv(), stdio: "ignore" },
      );
      execFileSync("git", ["checkout", "-q", "--detach"], {
        cwd: other,
        env: cleanGitEnv(),
        stdio: "ignore",
      });
      const saved = process.env.GIT_DIR;
      process.env.GIT_DIR = join(other, ".git");
      try {
        git("commit", "-q", "--allow-empty", "-m", "two");
        expect(releaseRun(cleanGitEnv(), dir)).toBe(false);
        expect(releaseRun({}, dir)).toBe(false);
      } finally {
        if (saved === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = saved;
      }
      const count = (cwd: string) =>
        execFileSync("git", ["rev-list", "--count", "HEAD"], {
          cwd,
          env: cleanGitEnv(),
          encoding: "utf8",
        }).trim();
      expect(count(dir)).toBe("2");
      expect(count(other)).toBe("1");
      expect(releaseRun(cleanGitEnv(), dir)).toBe(false);
      expect(releaseRun({ ...cleanGitEnv(), KIT_RELEASE_TREE: "1" }, dir)).toBe(true);
      git("checkout", "-q", "--detach");
      expect(releaseRun(cleanGitEnv(), dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the PR run keeps a test for each guard of a release unit", () => {
    const pr = unitsOfRun(false) as Unit[];
    const inUnit = (id: string) => pr.find((u) => u.id === id);
    // The pin scope (RB1): blob-pins in int:pg-core, blob-pins-memory-store in the unit project.
    expect(inUnit("int:pg-core")?.files).toContain("tests/integration/blob-pins.test.ts");
    expect(statSync(join(ROOT, "tests/unit/blob-pins-memory-store.test.ts")).isFile()).toBe(true);
    // The gateway tokens: AC13 and AC10 in e2e:local-cli, AC20 in e2e:suspend-resume.
    expect(inUnit("e2e:local-cli")).toBeDefined();
    expect(inUnit("e2e:suspend-resume")).toBeDefined();
    const src = readFileSync(join(ROOT, E2E_FILE), "utf8");
    for (const [flow, test] of [
      ["local-cli", "BFS-1 AC13:"],
      ["local-cli", "BFS-1 AC10:"],
      ["suspend-resume", "BFS-1 AC20:"],
    ]) {
      expect(src, test).toMatch(new RegExp(`it\\.runIf\\(inFlow\\("${flow}"\\)\\)\\(\\s*"${test}`));
    }
  });

  it("the vitest projects split the integration files from the console e2e file", async () => {
    const config = (await import("../../vitest.config.js")).default as {
      test?: {
        projects?: Array<{
          test?: {
            name?: string;
            include?: string[];
            exclude?: string[];
            globalSetup?: string[];
            fileParallelism?: boolean;
          };
        }>;
      };
    };
    const project = (name: string) => config.test?.projects?.find((p) => p.test?.name === name);
    expect(project("integration")?.test?.exclude).toContain(E2E_FILE);
    const e2e = project("e2e")?.test;
    expect(e2e?.include).toEqual([E2E_FILE]);
    expect(e2e?.fileParallelism).toBe(false);
    expect(e2e?.globalSetup).toEqual(["tests/integration/helpers/global-setup-postgres.ts"]);
  });

  it("the kit unit list has a build unit, then every unit of the group, each with a JUnit report", () => {
    const list = (release: string) =>
      JSON.parse(
        execFileSync("node", ["scripts/kit-units.mjs"], {
          cwd: ROOT,
          encoding: "utf8",
          env: { ...process.env, KIT_CHECKS: "", KIT_LEVEL_CHECKS: "", KIT_RELEASE_TREE: release },
        }),
      ).units as Array<{ id: string }>;
    // This checkout's HEAD decides the run without KIT_RELEASE_TREE; with it, every unit runs.
    const run = new Set((unitsOfRun(releaseRun({})) as Unit[]).map((u) => u.id));
    const other = list("").map((u) => u.id);
    expect(other.filter((id) => ALL.some((u) => u.id === id))).toEqual(
      ALL.filter((u) => run.has(u.id)).map((u) => u.id),
    );
    const kit = list("1") as Array<{
      id: string;
      check: string;
      estSecs?: number;
      argv: string[];
      report?: string;
      place?: string;
    }>;
    expect(new Set(kit.map((u) => u.id)).size).toBe(kit.length);
    for (const [check, group, build] of [
      ["verify", "integration", "verify:build"],
      ["test:e2e:gate", "e2e", "e2e:build"],
    ] as const) {
      const mac = kit.filter((u) => u.check === check && u.place === "mac");
      expect(mac.map((u) => u.id)).toEqual([build, ...ofGroup(group).map((u) => u.id)]);
      expect(mac[0]?.argv.slice(0, 4)).toEqual(["node", "scripts/check-units.mjs", "start", group]);
      for (const unit of mac) {
        expect(unit.report, unit.id).toBe("junit");
        expect(unit.estSecs, unit.id).toBeGreaterThan(0);
      }
      for (const unit of mac.slice(1)) {
        expect(unit.argv).toEqual(["node", "scripts/check-units.mjs", "unit", unit.id]);
      }
    }
    expect(kit.find((u) => u.id === "verify:build")?.argv).toContain("--lint");
  });

  it("the Rust tests that a vitest file owns live where the skips of rust-gate expect them", async () => {
    const { OWNED_TESTS } = await rustOwned();
    const withProperties = rustFiles(ROOT)
      .filter((path) => /\bmod property_tests\b/.test(readFileSync(path, "utf8")))
      .map((path) => path.slice(ROOT.length + 1))
      .sort();
    // tests/unit/rust-properties.test.ts runs the property tests of these two crates only.
    expect(withProperties).toEqual([
      "crates/brainfs-core/src/claims.rs",
      "crates/brainfs-core/src/vfs.rs",
      "crates/brainfs-gateway/src/token.rs",
    ]);
    // An inventory: `property_tests` names only the module lines of the owned modules.
    const sources = Object.fromEntries(
      rustFiles(ROOT).map((path) => [path.slice(ROOT.length + 1), readFileSync(path, "utf8")]),
    );
    expect(propertyTestsOutside(sources)).toEqual([]);
    // Each owned single test is declared once: its full-name skip drops no other test.
    expect(
      placesOf(sources, "a_save_older_than_a_remote_delete_does_not_bring_the_path_back"),
    ).toEqual([
      "crates/brainfs-mount/src/lib.rs: a_save_older_than_a_remote_delete_does_not_bring_the_path_back",
    ]);
    expect(placesOf(sources, "a_wildcard_base_takes_no_recursive_shortcut")).toEqual([
      "crates/brainfs-core/src/claims.rs: a_wildcard_base_takes_no_recursive_shortcut",
    ]);
    expect(OWNED_TESTS).toEqual([
      "tests::a_save_older_than_a_remote_delete_does_not_bring_the_path_back",
      "claims::property_tests::a_wildcard_base_takes_no_recursive_shortcut",
    ]);
  });

  it("the Rust gate skips each owned test by its whole name: a longer name still runs", async () => {
    const { exactSkipArgs, listedTests, moduleTests, OWNED_TESTS, ownedTests } = await rustOwned();
    const save = "tests::a_save_older_than_a_remote_delete_does_not_bring_the_path_back";
    const wildcard = "claims::property_tests::a_wildcard_base_takes_no_recursive_shortcut";
    const names = [
      "claims::property_tests::patterns_overlap_is_symmetric",
      wildcard,
      `${wildcard}_twice`,
      "claims::my_property_tests::not_owned",
      "claims::property_tests_extra::not_owned",
      save,
      `${save}_twice`,
      `other_${save}`,
      "vfs::tests::plain",
    ];
    expect(ownedTests(names)).toEqual([
      "claims::property_tests::patterns_overlap_is_symmetric",
      wildcard,
      `${wildcard}_twice`,
      save,
    ]);
    expect(exactSkipArgs(names)).toEqual([
      "--exact",
      ...ownedTests(names).flatMap((name) => ["--skip", name]),
    ]);
    // tests/unit/rust-properties.test.ts runs the module tests but the single owned ones.
    expect(moduleTests(names).filter((n) => !OWNED_TESTS.includes(n))).toEqual([
      "claims::property_tests::patterns_overlap_is_symmetric",
      `${wildcard}_twice`,
    ]);
    expect(
      listedTests(
        "a::b: test\nsrc/lib.rs - f (line 3): test\nx: benchmark\n\n2 tests, 0 benchmarks\n",
      ),
    ).toEqual(["a::b", "src/lib.rs - f (line 3)"]);
    // Both cargo runs of the gate take these skips: the unit run and each Mac test binary.
    const gate = readFileSync(join(ROOT, "scripts/rust-gate.mjs"), "utf8");
    expect(gate).toContain("exactSkipArgs(cargoTestNames(test))");
    expect(gate).toContain('exactSkipArgs(listedTests(list.stdout ?? ""))');
    expect(gate).not.toMatch(/"--skip"/);
  });

  it("the Rust unit run takes the doc tests, as cargo test --workspace on dev did", () => {
    const gate = readFileSync(join(ROOT, "scripts/rust-gate.mjs"), "utf8");
    const unitMode = gate.slice(
      gate.indexOf('mode === "unit"'),
      gate.indexOf('mode === "mac-build"'),
    );
    // No target flag (--lib, --tests, --bins) narrows it, so cargo runs the doc tests as well.
    expect(unitMode).toContain('const test = ["test", "--workspace", "--locked"];');
    expect(unitMode).not.toMatch(/"--(lib|tests|bins)"/);
  });

  it("pnpm verify by hand still runs every vitest project: unit, integration and e2e", () => {
    const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
    expect(scripts.verify).toBe("pnpm validate && pnpm test:all");
    const all: string = scripts["test:all"];
    expect(all).toContain("vitest run --project unit");
    expect(all).toContain("node scripts/check-units.mjs run integration");
    expect(all).toContain("RUN_INTEGRATION=1 node scripts/check-units.mjs run e2e");
    // The kit's e2e checks run the same group.
    expect(scripts["test:e2e:console"]).toBe(
      "RUN_INTEGRATION=1 node scripts/check-units.mjs run e2e",
    );
    expect(scripts["test:e2e:gate"]).toBe(scripts["test:e2e:console"]);
  });

  it("a unit's exit file counts only when it holds a whole number", () => {
    expect(exitOf("0\n")).toBe(0);
    expect(exitOf("3")).toBe(3);
    // Only an exit status of the system counts: a larger number exits 0 in a shell (256 % 256).
    expect(exitOf("255")).toBe(255);
    expect(exitOf("256")).toBe(1);
    expect(exitOf("1000")).toBe(1);
    // A file read while its writer is still on it is empty or cut: a failure, never exit 0.
    expect(exitOf("")).toBe(1);
    expect(exitOf("  ")).toBe(1);
    expect(exitOf("0x")).toBe(1);
    const src = readFileSync(join(ROOT, "scripts/check-units.mjs"), "utf8");
    // The writer puts the whole file in place with one rename.
    expect(src).toMatch(/function writeWhole[\s\S]*?renameSync/);
    expect(src).toMatch(/writeWhole\([^)]*exit/);
  });

  it("a unit never inherits BRAINFS_TEST_BUILD, so no lane cleans the shared target", () => {
    const unit = ALL.find((u) => u.id === "int:nfs-mac") as Unit;
    const env = unitEnv(unit, { BRAINFS_TEST_BUILD: "1", PATH: "/bin" });
    expect(env.BRAINFS_TEST_BUILD).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(env.RUN_INTEGRATION).toBe("1");
    expect(env.BRAINFS_MOUNT_TRANSPORT).toBe(unit.env?.BRAINFS_MOUNT_TRANSPORT);
  });

  it("a RUN_INTEGRATION of 0 or empty in the shell skips no integration suite of a unit", () => {
    for (const id of ["int:pg-core", "e2e:local-cli"]) {
      const unit = ALL.find((u) => u.id === id) as Unit;
      for (const value of ["0", "", "false"]) {
        expect(unitEnv(unit, { RUN_INTEGRATION: value }).RUN_INTEGRATION, `${id} ${value}`).toBe(
          "1",
        );
      }
    }
  });

  it("the Rust units run the integration test targets of each crate too", () => {
    const gate = readFileSync(join(ROOT, "scripts/rust-gate.mjs"), "utf8");
    expect(gate).toContain('["-p", "brainfs-mount", "--tests"]');
    expect(gate).toContain('["-p", "brainfs-cli", "--tests"]');
    // The unit run takes every default target, the doc tests too: no target selection flag.
    expect(gate).toContain('const test = ["test", "--workspace", "--locked"];');
    expect(gate).toContain('runCargo([...test, "--", ...exactSkipArgs(cargoTestNames(test))]);');
  });

  it("the shared-describe check refuses a child of no flow or of a flow outside its describe", () => {
    const src = (child: string) =>
      [
        'describe("x", () => {',
        '  describe.runIf(inFlow("bench") || inFlow("bench-live"))("shared", () => {',
        '      it.runIf(inFlow("bench"))("one", () => {});',
        `      ${child}`,
        "  });",
        "});",
      ].join("\n");
    expect(sharedDescribes(src('it.runIf(inFlow("bench-live"))("two", () => {});'))).toEqual({
      shared: 1,
      problems: [],
    });
    expect(
      sharedDescribes(src('it.runIf(inFlow("local-cli"))("two", () => {});')).problems,
    ).toEqual([
      'flow local-cli is not a flow of its describe: it.runIf(inFlow("local-cli"))("two", () => {});',
    ]);
    // A one-flow describe with a child of another flow loses that child too.
    const single = [
      'describe("x", () => {',
      '  describe.runIf(inFlow("local-cli"))("one flow", () => {',
      '    it.runIf(inFlow("suspend-resume"))("lost", () => {});',
      "  });",
      "});",
    ].join("\n");
    expect(sharedDescribes(single).problems).toEqual([
      'flow suspend-resume is not a flow of its describe: it.runIf(inFlow("suspend-resume"))("lost", () => {});',
    ]);
    // A test two describes deep gates on a flow of each gated describe around it.
    const nested = [
      'describe("x", () => {',
      '  describe.runIf(inFlow("local-cli") || inFlow("suspend-resume"))("both", () => {',
      '    it.runIf(inFlow("local-cli"))("a", () => {});',
      '    it.runIf(inFlow("suspend-resume"))("b", () => {});',
      '    describe.runIf(inFlow("local-cli"))("inner", () => {',
      '      it.runIf(inFlow("suspend-resume"))("lost", () => {});',
      "    });",
      "  });",
      "});",
    ].join("\n");
    expect(sharedDescribes(nested).problems).toContain(
      'flow suspend-resume is not a flow of its describe: it.runIf(inFlow("suspend-resume"))("lost", () => {});',
    );
    expect(sharedDescribes(src('it("two", () => {});')).problems).toEqual([
      'not gated on one flow: it("two", () => {});',
    ]);
    // An ungated test in an ungated describe under a shared describe runs in both flows; under
    // a describe of one flow it runs once.
    const deep = [
      'describe("x", () => {',
      '  describe.runIf(inFlow("local-cli") || inFlow("suspend-resume"))("both", () => {',
      '    it.runIf(inFlow("local-cli"))("a", () => {});',
      '    it.runIf(inFlow("suspend-resume"))("b", () => {});',
      '    describe("plain", () => {',
      '      it("twice", () => {});',
      "    });",
      '    describe.runIf(inFlow("local-cli"))("one", () => {',
      '      it("once", () => {});',
      "    });",
      "  });",
      "});",
    ].join("\n");
    expect(sharedDescribes(deep).problems).toEqual([
      'not gated on one flow: it("twice", () => {});',
    ]);
    // A gate written on more lines than one is read whole, and a gate of no flow is refused.
    const split = [
      'describe("x", () => {',
      '  describe.runIf(inFlow("local-cli"))("one flow", () => {',
      "    it.runIf(",
      '      inFlow("suspend-resume"),',
      '    )("lost", () => {});',
      '    it.runIf(process.env.X === "1")("no flow", () => {});',
      "  });",
      "});",
    ].join("\n");
    expect(sharedDescribes(split).problems).toEqual([
      "flow suspend-resume is not a flow of its describe: it.runIf(",
      'gated on no flow: it.runIf(process.env.X === "1")("no flow", () => {});',
    ]);
  });

  it("the Rust inventory takes every .rs file of the repository, package tests too", () => {
    const root = mkdtempSync(join(tmpdir(), "check-units-rs-"));
    try {
      for (const rel of [
        "crates/a/src/lib.rs",
        "packages/brainfs/tests/example.rs",
        "packages/brainfs/src/x.rs",
        "target/debug/build/gen.rs",
        "node_modules/pkg/y.rs",
      ]) {
        mkdirSync(join(root, rel, ".."), { recursive: true });
        writeFileSync(join(root, rel), "");
      }
      expect(
        rustFiles(root)
          .map((p) => p.slice(root.length + 1))
          .sort(),
      ).toEqual([
        "crates/a/src/lib.rs",
        "packages/brainfs/src/x.rs",
        "packages/brainfs/tests/example.rs",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the property_tests check refuses any other Rust name that holds property_tests", () => {
    const owned = "#[cfg(test)]\nmod property_tests {\n    fn a() {}\n}\n";
    expect(propertyTestsOutside({ "a.rs": owned })).toEqual([]);
    expect(
      propertyTestsOutside({ "b.rs": "#[test]\nfn claim_property_tests_hold() {}\n" }),
    ).toEqual(["b.rs: fn claim_property_tests_hold() {}"]);
    expect(propertyTestsOutside({ "c.rs": "mod other_property_tests {\n}\n" })).toEqual([
      "c.rs: mod other_property_tests {",
    ]);
  });

  it("a cargo log becomes a JUnit report with one case for each test", () => {
    const log = [
      "     Running /x/target/debug/deps/brainfs_mount-1",
      "test tests::a ... ok",
      "test tests::b ... FAILED",
      "test tests::c ... ignored",
      "     Running /x/target/debug/deps/brainfs-2",
      "test cli::d ... ok",
    ].join("\n");
    const xml = cargoJunit(log, "int:rust", 1);
    expect(xml).toContain('tests="3" failures="1" errors="0" skipped="1"');
    expect(xml).toContain('tests="1" failures="0" errors="0" skipped="0"');
    expect(xml).toContain('name="tests::b"><failure');
    // A failed run with no failed test still fails a case.
    expect(cargoJunit("", "int:rust", 101)).toContain('name="int:rust exits 0"><failure');
  });
});
