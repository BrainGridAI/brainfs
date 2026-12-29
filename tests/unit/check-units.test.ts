// The test units of the check run (scripts/check-units.mjs, scripts/kit-units.mjs): each test runs
// once, in one unit, and no test file or Rust test is left out of every unit.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cargoJunit,
  E2E_FILE,
  E2E_FLOWS,
  integrationFiles,
  RELEASE_UNITS,
  releaseRun,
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

/** Every .rs file under a folder, skipping target/ and node_modules/. */
function rustFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "target" || name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...rustFiles(path));
    else if (name.endsWith(".rs")) out.push(path);
  }
  return out;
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
    const files = integrationFiles();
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
    // A describe of more than one flow gates each of its tests to one flow, so no test runs twice.
    const lines = src.split("\n");
    const starts = lines.flatMap((line, i) => (/^ {2}(describe|it|test)\b/.test(line) ? [i] : []));
    const shared = starts.filter((i) => lines[i]?.includes(" || "));
    expect(shared.length).toBeGreaterThan(1);
    for (const start of shared) {
      const end = starts.find((i) => i > start) ?? lines.length;
      const tests = lines.slice(start, end).filter((line) => /^ {6}(it|test)\b/.test(line));
      expect(tests.length, lines[start]).toBeGreaterThan(1);
      for (const line of tests) {
        expect(line, line).toMatch(/^ {6}it\.runIf\(inFlow\("[a-z-]+"\)\)\(/);
      }
    }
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
          stdio: "ignore",
        });
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "one");
      expect(releaseRun({}, dir)).toBe(false);
      expect(releaseRun({ KIT_RELEASE_TREE: "1" }, dir)).toBe(true);
      git("checkout", "-q", "--detach");
      expect(releaseRun({}, dir)).toBe(true);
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

  it("the Rust tests that a vitest file owns live where the skips of rust-gate expect them", () => {
    const withProperties = rustFiles(join(ROOT, "crates"))
      .concat(rustFiles(join(ROOT, "packages/brainfs/src")))
      .filter((path) => /\bmod property_tests\b/.test(readFileSync(path, "utf8")))
      .map((path) => path.slice(ROOT.length + 1))
      .sort();
    // tests/unit/rust-properties.test.ts runs the property tests of these two crates only.
    expect(withProperties).toEqual([
      "crates/brainfs-core/src/claims.rs",
      "crates/brainfs-core/src/vfs.rs",
      "crates/brainfs-gateway/src/token.rs",
    ]);
    const gate = readFileSync(join(ROOT, "scripts/rust-gate.mjs"), "utf8");
    expect(gate).toContain('"property_tests",');
    expect(gate).toContain(
      '"tests::a_save_older_than_a_remote_delete_does_not_bring_the_path_back",',
    );
    const props = readFileSync(join(ROOT, "tests/unit/rust-properties.test.ts"), "utf8");
    expect(props).toContain(
      '"claims::property_tests::a_wildcard_base_takes_no_recursive_shortcut"',
    );
  });

  it("no Rust doc comment holds a code block: the runs have no doc test to leave out", () => {
    const withDocTests = rustFiles(join(ROOT, "crates"))
      .concat(rustFiles(join(ROOT, "packages/brainfs/src")))
      .filter((path) => /^\s*\/\/[/!]\s*```/m.test(readFileSync(path, "utf8")));
    // A doc test needs `cargo test --doc` in a unit: add it to rust-gate.mjs with the first one.
    expect(withDocTests).toEqual([]);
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
